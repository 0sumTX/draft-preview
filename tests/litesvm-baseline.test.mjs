import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { buildReceipt, readObservations } from "../litesvm.mjs";

function rejection(line, error = "AlreadyProcessed", file = "tests.rs") {
  return {
    id: `pre_program_rejection:retry:${file}:${line}:${error}`,
    kind: "pre_program_rejection", test: "retry", file, line, confidence: "confirmed",
  };
}

test("line moves keep old receipt IDs usable and match each assertion only once", () => {
  const base = buildReceipt({ all_findings: [rejection(5), rejection(20)] });
  function compare(...findings) {
    return buildReceipt({ all_findings: findings }, null, { baseReceipt: base });
  }
  const shifted = compare(rejection(6), rejection(21));
  assert.equal(shifted.summary.existing_count, 2);
  assert.equal(shifted.summary.fixed_count, 0);
  assert.equal(shifted.findings[0].line, 6);
  assert.equal(compare(rejection(6), rejection(19), rejection(20)).summary.blocking_count, 1);
  assert.equal(compare(rejection(20)).fixed[0].line, 5);
  assert.equal(compare(rejection(20, "BlockhashNotFound")).summary.blocking_count, 1);
  assert.equal(compare(rejection(20, "AlreadyProcessed", "other.rs")).summary.blocking_count, 1);
});

test("only the asserted program error replaces a known duplicate without a drift alarm", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "draft-refusal-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const program = "Hook111111111111111111111111111111111111111";
  const base = JSON.parse(JSON.stringify(buildReceipt({
    programs: [{ program_id: program, loaded: true }],
    failures: [{ test: "retry", file: "tests.rs", line: 5, error: "AlreadyProcessed", reached_program: false, broad_assertion: true }],
    all_findings: [rejection(5)],
  })));
  function check(assertion, prior = base, repeats = 1) {
    writeFileSync(join(dir, "tests.rs"), [
      "fn retry() {",
      '    let failure = svm.send_transaction(tx).expect_err("retry should fail");',
      "    " + assertion,
      "}",
    ].join("\n"));
    const failure = `tx\tretry\terr\t1\tInstructionError(0, Custom(42))\t${program}\t${program}\ttests.rs\t2\t23\n`;
    const events = `observed\nprogram\tretry\t${program}\t${"a".repeat(64)}\t4096\n` + failure.repeat(repeats);
    const obs = readObservations(events, dir);
    return buildReceipt(obs, null, { baseReceipt: prior });
  }
  const exact = "assert_eq!(failure.err, TransactionError::InstructionError(0, InstructionError::Custom(42)));";
  const drift = receipt => receipt.findings.some(f => f.kind === "refusal_drift");
  assert.ok(drift(check("let _ = failure;")));
  assert.ok(drift(check("// " + exact)));
  assert.ok(drift(check(exact.replace("failure.err", "other.err"))));
  assert.ok(drift(check(exact.replace("42", "41"))));
  assert.ok(drift(check(exact, base, 2)));
  assert.ok(drift(check(exact, { ...base, programs: [{ program_id: "Other", loaded: true }] })));
  assert.ok(drift(check(exact, { ...base, findings: [rejection(5), rejection(20)] })));
  assert.ok(drift(check(exact, { ...base, findings: [] })));
  assert.ok(drift(check(exact, { ...base, failures: [...base.failures, { test: "retry", error: "Other" }] })));
  assert.ok(drift(check(exact, { ...base, failures: [{ test: "retry", error: "InstructionError(0, Custom(41))", reached_program: true }] })));
  const fixed = check(exact);
  assert.equal(fixed.summary.blocking_count, 0);
  assert.equal(fixed.summary.fixed_count, 1);
});
