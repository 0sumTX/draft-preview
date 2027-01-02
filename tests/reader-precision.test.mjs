import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const cli = process.env.TEST_CLI || fileURLToPath(new URL("../cli.mjs", import.meta.url));
function checkout(t) {
  const cwd = mkdtempSync(join(tmpdir(), "draft-reader-v2-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q"], { cwd });
  const file = name => join(cwd, name);
  const write = (name, body) => writeFileSync(file(name), body);
  const run = (...args) => {
    const result = spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf8", env: { PATH: process.env.PATH } });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  return { cwd, file, write, run };
}

test("RPC parameter arrays keep the scope where their options were defined", t => {
  const { write, run } = checkout(t);
  write("reader.ts", [
    "const opts = { maxSupportedTransactionVersion: 0 };",
    "const params = [sig, opts] as const;",
    "const version = 0;",
    "const base = { params: [sig, { maxSupportedTransactionVersion: version }] };",
    "const blocks = [slot, { transactionDetails: 'full', maxSupportedTransactionVersion: 0 }];",
    "export function read() {",
    "  const opts = { maxSupportedTransactionVersion: 1 };",
    "  const version = 1;",
    "  const alias = blocks;",
    "  rpc('getBlock', alias);",
    "  const second = { method: 'getTransaction', ...base };",
    "  return { method: 'getTransaction', params };",
    "}",
    "const headers = [slot, { transactionDetails: 'none', maxSupportedTransactionVersion: 0 }];",
    "rpc('getBlock', headers);",
    "const unknown = [...args, { maxSupportedTransactionVersion: 0 }];",
    "rpc('getBlock', unknown);",
    "const config = [sig, { maxSupportedTransactionVersion: 0 }];",
    "export function body(config) { return { method: 'getTransaction', params: config }; }",
  ].join("\n"));
  const full = run("preflight");
  assert.deepEqual([...full.matchAll(/reader\.ts:(\d+) · RPC limit v0/g)].map(m => m[1]).sort(), ["1", "4", "5"]);
  assert.doesNotMatch(full, /RPC limit v1/);
  assert.match(run(), /\(\+2 more\).*public blocks or external transactions/);
});

test("counterexample 1: base58 signature literal stays visible in bare advisory and preflight", t => {
  const { write, run } = checkout(t);
  write("reader.ts", [
    "export async function read(conn: any) {",
    "  return conn.getTransaction('5KbMUp9SiUavFvF1MYgDjEDLBSSy9MSowos9aRS4hdEuN1ZM2neEqjdNio3jdBbCk8gAAdJX6sSYYWNsjxorbTLk', { maxSupportedTransactionVersion: 0 });",
    "}",
  ].join("\n"));
  const bare = run();
  assert.match(bare, /^0tx · SCANNED · 1 file checked/m);
  assert.doesNotMatch(bare, /REVIEW|No action suggested/);
  assert.match(bare, /RPC · v0 limit at reader\.ts:2 · Reads external transactions\? Test a v1 transaction\. See preflight for details\./);
  assert.match(bare, /Runtime compatibility remains untested\./);
  const pre = run("preflight");
  assert.match(pre, /v1 transactions · SIMD-0385[\s\S]*reader\.ts:2 · RPC limit v0/);
  assert.doesNotMatch(pre, /Reference only · v1 transactions/);
});

test("counterexample 2: catch reading another signature at cap 1 and rethrowing stays visible", t => {
  const { write, run } = checkout(t);
  write("reader.ts", [
    "export async function read(conn: any, signature: string, otherSignature: string) {",
    "  try { return await conn.getTransaction(signature, { maxSupportedTransactionVersion: 0 }); }",
    "  catch (err) {",
    "    await conn.getTransaction(otherSignature, { maxSupportedTransactionVersion: 1 });",
    "    throw err;",
    "  }",
    "}",
  ].join("\n"));
  const bare = run();
  assert.match(bare, /^0tx · SCANNED · 1 file checked/m);
  assert.doesNotMatch(bare, /REVIEW|No action suggested/);
  assert.match(bare, /RPC · v0 limit at reader\.ts:2 · Reads external transactions\? Test a v1 transaction\. See preflight for details\./);
  const pre = run("preflight");
  assert.match(pre, /v1 transactions · SIMD-0385[\s\S]*reader\.ts:2 · RPC limit v0/);
  assert.doesNotMatch(pre, /Reference only · v1 transactions/);
});

test("counterexample 3: nested unresolved spread or computed key can override transactionDetails none", t => {
  const { write, run } = checkout(t);
  write("spreads.ts", [
    "export function readNestedUnknown(conn: any, slot: number, overrides: Record<string, unknown>) {",
    "  const base = { ...overrides };",
    "  return conn.getBlock(slot, { transactionDetails: 'none', ...base, maxSupportedTransactionVersion: 0 });",
    "}",
    "export function readNestedComputed(conn: any, slot: number, k: string) {",
    "  const base = { [k]: 'full' };",
    "  return conn.getBlock(slot, { transactionDetails: 'none', ...base, maxSupportedTransactionVersion: 0 });",
    "}",
    "export function readNestedSafe(conn: any, slot: number) {",
    "  const safe = { rewards: false };",
    "  return conn.getBlock(slot, { transactionDetails: 'none', ...safe, maxSupportedTransactionVersion: 0 });",
    "}",
    "export function readNestedOverrideBackToNone(conn: any, slot: number, overrides: Record<string, unknown>) {",
    "  const safe = { ...overrides, transactionDetails: 'none' };",
    "  return conn.getBlock(slot, { ...safe, maxSupportedTransactionVersion: 0 });",
    "}",
  ].join("\n"));
  const bare = run();
  assert.match(bare, /^0tx · SCANNED · 1 file checked/m);
  assert.doesNotMatch(bare, /REVIEW|No action suggested/);
  assert.match(bare, /RPC · v0 limit at spreads\.ts:3 \(\+1 more\) · Reads public blocks\? Test a v1 block\. See preflight for details\./);
  const pre = run("preflight");
  assert.match(pre, /spreads\.ts:3 · RPC limit v0/);
  assert.match(pre, /spreads\.ts:7 · RPC limit v0/);
  assert.doesNotMatch(pre, /spreads\.ts:(?:11|15)\b/);
});

test("verified header-only and signature-only block reads stay quiet while same-file full/accounts/omitted/dynamic stay visible", t => {
  const { write, run } = checkout(t);
  write("api.ts", [
    "const NONE = 'none' as const;",
    "const SIGS = `signatures`;",
    "const FULL = 'full';",
    "const headerOpts = { transactionDetails: NONE, maxSupportedTransactionVersion: 0 };",
    "export async function readAll(rpc: any, slot: bigint, mode: string, extra: Record<string, unknown>) {",
    "  await rpc.getBlock(slot, { maxSupportedTransactionVersion: 0, transactionDetails: 'none', rewards: false });",
    "  await rpc.getParsedBlock(Number(slot), { maxSupportedTransactionVersion: 0, transactionDetails: 'signatures' });",
    "  await rpc.getBlock(slot, headerOpts);",
    "  await rpc.getBlock(slot, { transactionDetails: SIGS, maxSupportedTransactionVersion: 0 });",
    "  await rpc('getBlock', [slot, { transactionDetails: 'none', maxSupportedTransactionVersion: 0 }]);",
    "  const raw = { jsonrpc: '2.0', method: 'getBlock', params: [slot, { transactionDetails: 'signatures', maxSupportedTransactionVersion: 0 }] };",
    "  const badRaw = { jsonrpc: '2.0', method: 'getParsedTransaction', params: ['sig', { maxSupportedTransactionVersion: 0 }] };",
    // Must stay visible:
    "  await rpc.getBlock(slot, { encoding: 'json', transactionDetails: 'full', maxSupportedTransactionVersion: 0 });",
    "  await rpc.getBlock(slot, { transactionDetails: 'accounts', maxSupportedTransactionVersion: 0 });",
    "  await rpc.getBlock(slot, { maxSupportedTransactionVersion: 0 });",
    "  await rpc.getBlock(slot, { transactionDetails: FULL, maxSupportedTransactionVersion: 0 });",
    "  await rpc.getBlock(slot, { transactionDetails: mode, maxSupportedTransactionVersion: 0 });",
    "  await rpc.getBlock(slot, { transactionDetails: 'none', ...extra, maxSupportedTransactionVersion: 0 });",
    "  return [raw, badRaw];",
    "}",
  ].join("\n"));
  const bare = run();
  assert.match(bare, /^0tx · SCANNED · 1 file checked/m);
  assert.doesNotMatch(bare, /REVIEW|No action suggested/);
  assert.match(bare, /RPC · v0 limit at api\.ts:13 \(\+5 more\) · Reads public blocks\? Test a v1 block\. See preflight for details\./);
  const pre = run("preflight");
  for (const quiet of [4, 6, 7, 8, 9, 10, 11, 12]) {
    assert.doesNotMatch(pre, new RegExp(`api\\.ts:${quiet}\\b`), `line ${quiet} should stay quiet`);
  }
  for (const live of [13, 14, 15, 16, 17, 18]) {
    assert.match(pre, new RegExp(`api\\.ts:${live} · RPC limit v0`), `line ${live} must stay visible`);
  }
});

test("header-only control alone returns SCANNED with No action suggested and quiet preflight", t => {
  const { write, run } = checkout(t);
  write("header.ts", "export const h = (c: any, s: number) => c.getBlock(s, { transactionDetails: 'none', maxSupportedTransactionVersion: 0 });\n");
  const bare = run();
  assert.match(bare, /^0tx · SCANNED · 1 file checked/m);
  assert.match(bare, /No action suggested from the files checked\./);
  assert.doesNotMatch(bare, /RPC · v0 limit|REVIEW|Reference details/);
  const pre = run("preflight");
  assert.doesNotMatch(pre, /SIMD-0385|RPC limit v0/);
});

test("shadowed transactionDetails constant and shared options preserve full-block visibility", t => {
  const { write, run } = checkout(t);
  write("shared.ts", [
    "const DETAILS = 'none';",
    "const sharedOpts = { maxSupportedTransactionVersion: 0 };",
    "export async function readBoth(rpc: any, slot: bigint, DETAILS: string) {",
    "  await rpc.getBlock(slot, { ...sharedOpts, transactionDetails: 'none' });",
    "  await rpc.getBlock(slot, { ...sharedOpts, transactionDetails: DETAILS });",
    "  await rpc.getBlock(slot, sharedOpts);",
    "}",
  ].join("\n"));
  const bare = run();
  assert.match(bare, /^0tx · SCANNED · 1 file checked/m);
  assert.match(bare, /RPC · v0 limit at shared\.ts:2 · Reads public blocks\? Test a v1 block\. See preflight for details\./);
  assert.match(run("preflight"), /shared\.ts:2 · RPC limit v0/);
});

test("accurate count past preflight 8-item cap, mixed block+tx wording, partial coverage, and mixed REVIEW findings", t => {
  const { write, run } = checkout(t);
  for (let i = 1; i <= 9; i++) {
    write(`f${String(i).padStart(2, "0")}.ts`, "export const r = (c: any, s: string) => c.getTransaction(s, { maxSupportedTransactionVersion: 0 });\n");
  }
  write("f10.ts", "export const b = (c: any, slot: number) => c.getBlock(slot, { maxSupportedTransactionVersion: 0 });\n");
  const bare = run();
  assert.match(bare, /^0tx · SCANNED · 10 files checked/m);
  assert.doesNotMatch(bare, /REVIEW|No action suggested/);
  assert.match(bare, /RPC · v0 limit at f01\.ts:1 \(\+9 more\) · Reads public blocks or external transactions\? Test v1 responses\. See preflight for details\./);
  assert.match(run("preflight"), /Additional matches omitted/);

  // Partial scan (INCOMPLETE + advisory, no unqualified 'No action suggested')
  write("broken.ts", "const x = ; rpc.getBlock(slot, { maxSupportedTransactionVersion: 0 });");
  const partial = run();
  assert.match(partial, /^0tx · INCOMPLETE · 10 files checked · Partial · 1 skipped/m);
  assert.match(partial, /RPC · v0 limit at f01\.ts:1 \(\+9 more\)/);
  assert.match(partial, /Coverage is incomplete\. Runtime compatibility remains untested\./);
  assert.doesNotMatch(partial, /No action suggested/);

  // Mixed finding: unrelated REVIEW (fixed rent formula) preserves REVIEW alongside RPC advisory
  write("rent.ts", "const rentPerByte = 6960;\nconst reserveRent = (size + 128) * rentPerByte;\n");
  const mixed = run();
  assert.match(mixed, /^0tx · REVIEW · 11 files checked · Partial · 1 skipped/m);
  assert.match(mixed, /Fixed rent estimates · SIMD-0437[\s\S]*rent\.ts:2 · 6,960 lamports per byte/);
  assert.match(mixed, /RPC · v0 limit at f01\.ts:1 \(\+9 more\)/);
});

test("non-production paths stay in preflight reference while operational scripts stay visible", t => {
  const { file, write, run } = checkout(t);
  const call = "export const read = (c, sig) => c.getTransaction(sig, { maxSupportedTransactionVersion: 0 });\n";
  const paths = [
    "packages/rpc-api/src/__typetests__/get-block-typetest.ts",
    "packages/docs-examples/payments/verify.ts",
    "docs/audit/check.mjs",
    "03-solution-demos/worker.js",
    "scripts/e2e/flow.mts",
    "scripts/devnet-smoke.ts",
    "scripts/smoke.ts",
    "src/test.ts",
    "src/rpc_test.js",
    "scripts/run-localnet-scenario.ts",
    "dist-backup/monitor.js",
  ];
  for (const p of paths) {
    mkdirSync(file(p.split("/").slice(0, -1).join("/")), { recursive: true });
    write(p, call);
  }
  const bare = run();
  assert.match(bare, /^0tx · SCANNED/m);
  assert.match(bare, /No action suggested from the files checked\./);
  assert.doesNotMatch(bare, /RPC · v0 limit|REVIEW/);
  assert.match(bare, /Reference details · npx @0tx\/cli preflight/);
  assert.match(run("preflight"), /Reference only · v1 transactions/);

  // Operational script in scripts/ stays visible in bare advisory
  write("scripts/revenue-scan.js", call);
  const after = run();
  assert.match(after, /^0tx · SCANNED/m);
  assert.match(after, /RPC · v0 limit at scripts\/revenue-scan\.js:1 · Reads external transactions\? Test a v1 transaction\. See preflight for details\./);
  assert.doesNotMatch(after, /No action suggested/);
});
