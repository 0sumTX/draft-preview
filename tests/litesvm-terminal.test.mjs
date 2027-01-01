import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { buildReceipt, formatReceiptMarkdown, formatReceiptTerminal, readObservations } from "../litesvm.mjs";

test("a failed transaction in a passing test gets a location and a fix in plain text", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "draft-term-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "tests.rs"), "fn retry() {\n  let res = svm.send_transaction(tx);\n  assert!(res.is_err());\n}");
  const obs = readObservations("observed\ntx\tretry\terr\t0\tAlreadyProcessed\t\t\ttests.rs\t2\t17\n", dir);
  const receipt = buildReceipt(obs, { passed: 1 });
  const plain = formatReceiptTerminal(receipt, true);
  assert.match(plain, /FAIL[\s\S]*tests.rs:\d[\s\S]*AlreadyProcessed[\s\S]*svm\.expire_blockhash\(\)/);
  assert.doesNotMatch(plain, /###|\*\*|<details>|<summary>/);
  assert.match(formatReceiptTerminal(receipt, false), /WARN/);
  assert.match(formatReceiptMarkdown(receipt, dir, true), /<details>/);
  const same = buildReceipt(obs, { passed: 1 }, { baseReceipt: receipt });
  assert.match(formatReceiptTerminal(same, true), /PASS[\s\S]*0 new, 0 fixed, 1 existing/);
  assert.match(formatReceiptMarkdown(same, dir, true), /1 confirmed issue remains/);
});

test("binary verification, observations and manifest-only coverage are distinct", () => {
  const receipt = buildReceipt({
    total_tx: 2, failed_tx: 1, pre_program_rejections: 0,
    binary_check: { status: "loaded_and_invoked", expected_sha256: "a".repeat(64), invoked_tx_count: 2 },
    all_findings: [{ confidence: "observation", file: "test.rs", message: "Review this error." }],
  }, { passed: 2 });
  const plain = formatReceiptTerminal(receipt, true);
  assert.match(plain, /PASS[\s\S]*Observation[\s\S]*Review this error/);
  assert.match(plain, /aaaaaaaaaaaa.*loaded and invoked/);
  assert.match(plain, /2 passed.*2 transactions/);
  const manifest = buildReceipt(null, { passed: 1 });
  assert.match(formatReceiptTerminal(manifest, true), /[Mm]anifest only/);
  assert.doesNotMatch(formatReceiptMarkdown(manifest, ".", true), /execution check passed/);
});

test("GitHub annotations stay relative to a symlinked checkout", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "draft-annotation-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const workspace = join(dir, "checkout");
  symlinkSync(dir, workspace, "dir");
  const original = process.env;
  t.after(() => { process.env = original; });
  process.env = { ...original, GITHUB_ACTIONS: "true", GITHUB_WORKSPACE: workspace };
  const log = t.mock.method(console, "log", () => {});
  const issue = { confidence: "confirmed", file: "tests.rs", line: 12, message: "Rejected" };
  formatReceiptMarkdown(buildReceipt({ all_findings: [issue] }), join(realpathSync(dir), "anchor"), true);
  assert.equal(log.mock.calls[0].arguments[0], "::error file=anchor/tests.rs,line=12::Rejected");
});
