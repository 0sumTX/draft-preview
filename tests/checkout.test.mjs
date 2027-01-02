import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../cli.mjs", import.meta.url));
function checkout(t) {
  const cwd = mkdtempSync(join(tmpdir(), "draft-checkout-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q"], { cwd });
  const file = name => join(cwd, name);
  const write = (name, body) => writeFileSync(file(name), body);
  const run = (...args) => {
    const result = spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf8", env: { PATH: cwd + ":" + process.env.PATH } });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  return { cwd, file, write, run };
}

const retry = `#[test]
fn rejects_second_deposit() {
    let mut bank = LiteSVM::new();
    let ix = deposit(10);
    let hash = bank.latest_blockhash();
    let tx = Transaction::new_signed_with_payer(&[ix], Some(&payer), &[&alice], hash);
    bank.send_transaction(tx).unwrap();
    let next_ix = deposit(10);
    let hash = bank.latest_blockhash();
    let next = Transaction::new_signed_with_payer(&[next_ix], Some(&payer), &[&alice], hash);
    let result = bank.send_transaction(next);
    assert!(result.is_err(), "CUSTOMER_MESSAGE");
}`;

test("bare CLI reviews a nested LiteSVM test without building, running project code or writing files", t => {
  const { cwd, file, write, run } = checkout(t);
  mkdirSync(file("anchor/programs/demo/src"), { recursive: true });
  write("anchor/Cargo.toml", "[workspace]");
  write("anchor/programs/demo/src/tests.rs", retry);
  write("cargo", "#!/bin/sh\n: > called\nexit 1");
  chmodSync(file("cargo"), 0o755);
  write("package.json", '{"scripts":{"test":": > called"}}');
  const before = readdirSync(cwd, { recursive: true }).sort();
  const output = run();
  assert.match(output, /REVIEW/);
  assert.match(output, /anchor\/programs\/demo\/src\/tests.rs:12.*rejects_second_deposit/);
  assert.match(output, /AlreadyProcessed/);
  assert.match(output, /expire_blockhash/);
  assert.match(output, /source only/i);
  assert.doesNotMatch(output, /CUSTOMER_MESSAGE|confirmed|recorded demo|Usage:/i);
  assert.deepEqual(readdirSync(cwd, { recursive: true }).sort(), before);
});

test("direct assertions get a source hint without inferring a duplicate from a different payer", t => {
  const { write, run } = checkout(t);
  const inline = retry.replace(/let result =[\s\S]*;\n}/, "assert!(bank.send_transaction(next).is_err());\n}");
  write("demo.rs", inline);
  assert.match(run(), /AlreadyProcessed/);
  write("demo.rs", inline.replace("Some(&payer)", "Some(&other)"));
  assert.match(run(), /is_err/);
  assert.doesNotMatch(run(), /AlreadyProcessed/);
});

test("a distinct transaction or fresh blockhash gets only broad assertion advice", t => {
  const { write, run } = checkout(t);
  for (const change of ["bank.expire_blockhash(); let next_ix = deposit(10);", "let next_ix = deposit(50);"]) {
    write("test.rs", retry.replace("let next_ix = deposit(10);", change));
    const output = run();
    assert.match(output, /is_err/);
    assert.doesNotMatch(output, /AlreadyProcessed|duplicate/i);
  }
});

test("same Rust spelling with a new amount or signer binding is not duplicate evidence", t => {
  const { write, run } = checkout(t);
  const amounts = retry.replace("let ix = deposit(10);", "let amount = 1; let ix = deposit(amount);")
    .replace("let next_ix = deposit(10);", "let amount = 2; let next_ix = deposit(amount);");
  const signers = retry.replace("let ix =", "let alice = Keypair::new(); let ix =")
    .replace("let next_ix =", "let alice = Keypair::new(); let next_ix =");
  for (const source of [amounts, signers]) {
    write("tests.rs", source);
    const output = run();
    assert.match(output, /Test accepts any error/);
    assert.doesNotMatch(output, /AlreadyProcessed|duplicate/i);
  }
  write("tests.rs", amounts.replace("let amount = 2; ", ""));
  assert.match(run(), /AlreadyProcessed/);
});

test("an explicit error, strings, comments, ignored files and symlinks do not trigger the hint", t => {
  const { file, write, run } = checkout(t);
  write("safe.rs", retry.replace(/assert!.*;/, "assert_eq!(result.unwrap_err().err, TransactionError::AlreadyProcessed);"));
  write("ignored.rs", retry);
  write(".gitignore", "ignored.rs\n");
  write("comment.rs", "/*" + retry + "*/\nconst SOURCE: &str = r#\"" + retry + "\"#;");
  assert.doesNotMatch(run(), /AlreadyProcessed|is_err|duplicate|REVIEW/i);
  symlinkSync(file("ignored.rs"), file("link.rs"));
  const partial = run();
  assert.match(partial, /partial/i);
  assert.match(partial, /link\.rs · linked path/);
  assert.doesNotMatch(partial, /AlreadyProcessed|is_err|No matching risk|clean/i);
});

test("incomplete scans explain size and parser gaps without exposing source or unsafe paths", t => {
  const { write, run } = checkout(t);
  write("pnpm-lock.yaml", "x".repeat(512*1024+1));
  write("reader.ts", "const PRIVATE_TEXT = ; rpc.getBlock(slot, {maxSupportedTransactionVersion: 0});");
  write("bad\npath.ts", "const a = 1;");
  write("valid.ts", "const b = 2;");
  for (const out of [run(), run("preflight")]) {
    assert.match(out, /1 file checked · Partial · 3 skipped/);
    assert.match(out, /pnpm-lock\.yaml · exceeds 512 KiB/);
    assert.match(out, /reader\.ts · could not parse/);
    assert.doesNotMatch(out, /PRIVATE_TEXT|bad\npath|RPC limit/);
  }
});

test("non-Rust repos still get release checks and a repo without supported files stays inconclusive", t => {
  const { write, run } = checkout(t);
  assert.match(run(), /No supported files checked/);
  write("app.ts", "connection.getTransaction(sig, { maxSupportedTransactionVersion: 0 });");
  const bare = run();
  assert.match(bare, /SCANNED/);
  assert.match(bare, /RPC · v0 limit at app\.ts:1 · Reads external transactions\? Test a v1 transaction\. See preflight for details\./);
  assert.doesNotMatch(bare, /No action suggested/);
  assert.match(run("preflight"), /app\.ts:1 .*RPC limit v0/);
});

test("protocol constants stay in preflight, a rent calculation using one still needs review", t => {
  const { write, run } = checkout(t);
  write("protocol.rs", "pub mod next { pub const LAMPORTS_PER_BYTE: u64 = 6333; }");
  write("schedule.ts", "export const rentPerByte = 6960;");
  assert.doesNotMatch(run(), /REVIEW|SIMD-0437|lamports per byte/);
  const details = run("preflight");
  assert.match(details, /Reference only[\s\S]*protocol\.rs:1[\s\S]*schedule\.ts:1/);
  assert.doesNotMatch(details, /Fixed rent estimates|getMinimumBalanceForRentExemption/);
  write("app.ts", "const rentPerByte = 6960;\nconst reserveRent = (space + 128) * rentPerByte;");
  write("cost.rs", "const LAMPORTS_PER_BYTE: u64 = 6333;\nfn quote(size:u64) { let rent = (size + 128) * LAMPORTS_PER_BYTE; }");
  const review = run();
  assert.match(review, /REVIEW[\s\S]*app\.ts:2[\s\S]*cost\.rs:2/);
  assert.doesNotMatch(review, /protocol\.rs|schedule\.ts|cost\.rs:1|app\.ts:1/);
});

test("type tests, examples, fixtures and a build pin alone are not application warnings", t => {
  const { file, write, run } = checkout(t);
  const call = "rpc.getBlock(slot, {maxSupportedTransactionVersion: 0});";
  for (const dir of ["__tests__", "examples", "__fixtures__"]) {
    mkdirSync(file(dir));
    write(dir + "/reader.ts",call);
  }
  write("parse.test-d.ts", call);
  write("Makefile", "SOLANA_CLI_VERSION = 4.4.2");
  write("examples/deploy.sh", "solana program extend $ID 1024");
  const quick = run();
  assert.match(quick, /SCANNED/);
  assert.doesNotMatch(quick, /REVIEW|RPC limit|SIMD-|upgrade failed/);
  const details = run("preflight");
  assert.match(details, /Makefile:1 · CLI 4\.4\.2 pin/);
  assert.match(details, /Reference only[\s\S]*examples\/reader.ts:1.*example/);
  assert.doesNotMatch(details, /-32015|Test maxSupported/);
  write("release.sh", "solana program extend $ID 1024");
  assert.match(run(), /REVIEW[\s\S]*release\.sh:1 · solana program extend/);
});

test("the default report gives a concise RPC advisory while preflight lists distinct readers and decoder guidance", t => {
  const { file, write, run } = checkout(t);
  const call = "rpc.getBlock(slot, {maxSupportedTransactionVersion: 0});\n";
  write("a.test.ts", call.repeat(12));
  for (let i=1; i<=5; i++) write("feature"+i+".ts",call);
  write("reader.ts",call);
  write("transactions.ts",call);
  const before = run();
  assert.match(before, /SCANNED/);
  assert.match(before, /RPC · v0 limit at feature1\.ts:1 \(\+6 more\) · Reads public blocks\? Test a v1 block\. See preflight for details\./);
  assert.doesNotMatch(before, /REVIEW|a\.test\.ts|No action suggested/);
  const pre = run("preflight");
  assert.match(pre, /feature1\.ts:1[\s\S]*reader\.ts:1[\s\S]*transactions\.ts:1/);
  assert.match(pre, /SDK.*decod/i);
  assert.match(pre, /a\.test\.ts/);
  rmSync(file("reader.ts"));
  assert.match(run(), /RPC · v0 limit at feature1\.ts:1 \(\+5 more\)/);
  assert.doesNotMatch(run("preflight"), /reader\.ts:1/);
});

test("proposed and in-development formats alone do not trigger REVIEW", t => {
  const { write, run } = checkout(t);
  write("sender.ts", "createTransactionMessage({version:0}); rpc.getBlock(slot,{maxSupportedTransactionVersion:1});");
  assert.match(run(),/SCANNED/);
  assert.match(run("preflight"),/SIMD-0741[\s\S]*SIMD-0759/);
});
