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
  const run = () => {
    const result = spawnSync(process.execPath, [cli], { cwd, encoding: "utf8", env: { PATH: cwd + ":" + process.env.PATH } });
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
  assert.doesNotMatch(partial, /AlreadyProcessed|is_err|No matching risk|clean/i);
});

test("non-Rust repos still get release checks and a repo without supported files stays inconclusive", t => {
  const { write, run } = checkout(t);
  assert.match(run(), /No supported files checked/);
  write("app.ts", "connection.getTransaction(sig, { maxSupportedTransactionVersion: 0 });");
  assert.match(run(), /app.ts:1 .*RPC limit v0/);
});
