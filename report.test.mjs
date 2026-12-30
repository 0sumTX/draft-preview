import assert from "node:assert/strict";
import { test } from "node:test";
import { formatComment, parseEvidenceLocator } from "./lib.mjs";
import { DRAFT_REPORT_SCHEMA, evaluateDraftReport, parseDraftReport, parseExamples, reconcileVerification } from "./report.mjs";

const binarySha256 = "a".repeat(64);
const openFinding = { case: "withdraw", source: "report", suite: "vault", kind: "behavior", total: 1, commit: "abc1234" };
const repair = {
  schema: DRAFT_REPORT_SCHEMA,
  suite: openFinding.suite,
  status: "passed",
  headline: "Withdrawal repaired",
  summary: "All balances match.",
  checks: { passed: 1 },
  binary_sha256: binarySha256,
  previous_finding: { status: "resolved", case: openFinding.case, commit: openFinding.commit },
  behavior: { status: "matched" },
};
const conflict = {
  ...repair,
  behavior: { status: "matched", first_difference: { case: "withdraw", expected: "100", observed: "99" } },
};

function parse(raw) {
  const result = parseDraftReport(raw);
  assert.ok(result.ok, result.error);
  return result.report;
}

test("a reported match with a first difference cannot verify the candidate", () => {
  const draftReport = parse(conflict);
  assert.equal(draftReport.reported_status, "passed");
  assert.equal(draftReport.status, "incomplete");
  for (const report of [draftReport, conflict]) {
    const result = reconcileVerification({ draftReport: report, binarySha256, verifyCmdRan: true });
    assert.equal(result.drEval.binaryMatch, "matched");
    assert.equal(result.drEval.effectiveStatus, "incomplete");
    assert.equal(result.verifyStatus, "incomplete");
    assert.equal(result.verifyActionStatus, "incomplete");
    assert.equal(result.blocking, false);
  }
});

test("conflicting behavior cannot resolve a finding with or without PR history", () => {
  for (const previousEvidence of [null, { runs: 1, open_finding: openFinding }]) {
    const input = { kind: "verify", binarySha256, verifyCmdRan: true, previousEvidence };
    const body = formatComment({ ...input, draftReport: parse(conflict) });
    assert.doesNotMatch(body, /## Draft · Fixed|is now resolved|Withdrawal repaired|All balances match|Behavior matched/);
    assert.match(body, /Conflicting behavior evidence/);
    assert.match(body, /Case `withdraw`: expected 100, observed 99/);
    const evidence = parseEvidenceLocator(body);
    assert.equal(evidence.verify, "incomplete");
    if (previousEvidence) assert.deepEqual(evidence.open_finding, openFinding);

    const fixed = formatComment({ ...input, draftReport: parse(repair) });
    assert.match(fixed, /^## Draft · Fixed · Withdrawal repaired$/m);
    assert.equal(parseEvidenceLocator(fixed).open_finding, null);
  }
});

test("a behavior conflict cannot downgrade a failure or override a measured change", () => {
  for (const extra of [
    { status: "failed" }, { checks: { failed: 1 } },
    { previous_finding: { status: "still_failing", case: "withdraw" } },
    { findings: [{ severity: "error", title: "Bad balance" }] },
    { compute: { status: "within_budget", candidate_cu: 11, budget_cu: 10 } },
  ]) {
    const result = reconcileVerification({ draftReport: parse({ ...conflict, ...extra }), binarySha256 });
    assert.equal(result.verifyStatus, "failed");
    assert.equal(result.blocking, true);
  }
  for (const extra of [{ status: "changed" }, { checks: { changed: 1 } }]) {
    const draftReport = parse({ ...conflict, ...extra });
    assert.equal(evaluateDraftReport(draftReport, binarySha256).effectiveStatus, "changed");
    const body = formatComment({ kind: "verify", binarySha256, draftReport });
    assert.match(body, /^## Draft · Changes need review$/m);
    assert.doesNotMatch(body, /All balances match|Behavior matched|Fixed ·/);
  }
});

test("unchecked behavior with a first difference is incomplete unless a failure takes precedence", () => {
  const behavior = { ...conflict.behavior, status: "unchecked" };
  for (const [fields, expected] of [
    [{}, "incomplete"], [{ checks: { changed: 1 } }, "incomplete"],
    [{ status: "changed" }, "incomplete"], [{ checks: { skipped: 1 } }, "incomplete"],
    [{ checks: { failed: 1 } }, "failed"],
    [{ previous_finding: { status: "still_failing", case: "withdraw" } }, "failed"],
    [{ compute: { status: "within_budget", candidate_cu: 101, budget_cu: 100 } }, "failed"],
  ]) {
    const raw = { ...repair, behavior, ...fields };
    const parsed = parse(raw);
    assert.equal(parsed.status, expected);
    for (const draftReport of [raw, parsed]) {
      const verdict = reconcileVerification({ draftReport, binarySha256 });
      assert.equal(verdict.verifyStatus, expected);
      assert.equal(verdict.blocking, expected === "failed");
    }
  }
  assert.equal(parse({ ...repair, behavior: { status: "unchecked" } }).status, "passed");
});

test("unchecked differences show the case and observations without trusting the repair headline", () => {
  const first_difference = { case: "withdraw", expected: "100", observed: "99", impact: "user receives <99>" };
  const draftReport = parse({ ...repair, behavior: { status: "unchecked", first_difference } });
  const body = formatComment({ kind: "verify", binarySha256, draftReport,
    previousEvidence: { runs: 1, open_finding: openFinding } });
  assert.match(body, /^## Draft · Verification incomplete$/m);
  assert.match(body, /Case `withdraw`: expected 100, observed 99/);
  assert.ok(body.includes("user receives \\<99\\>"));
  assert.doesNotMatch(body, /claims a match|Withdrawal repaired|All balances match|is now resolved|<99>/);
  assert.deepEqual(parseEvidenceLocator(body).open_finding, openFinding);
});

const computeFinding = { ...openFinding, kind: "compute", budget_cu: 100 };

test("suite identity scopes still_failing and repeat failures to the original report", () => {
  const claim = { status: "still_failing", case: "withdraw" };
  const fail = (suite, previousEvidence, commitSha) => formatComment({
    kind: "failed", failedStage: "verify", binarySha256, previousEvidence, commitSha,
    draftReport: parse({ ...repair, suite, previous_finding: claim }),
  });
  const first = { runs: 1, open_finding: openFinding };
  const second = parseEvidenceLocator(fail("vault-v2", first, "def1234"));
  const other = { ...openFinding, suite: "vault-v2", commit: "def1234" };
  assert.deepEqual(second.open_finding, openFinding);
  assert.deepEqual(second.other_open_findings, [other]);
  const again = fail("vault-v2", second, "abcd123");
  assert.match(again, /Previously reported finding .*def1234.* remains/);
  const repeat = parseEvidenceLocator(again);
  assert.deepEqual(repeat.other_open_findings, [other]);
  const body = formatComment({ kind: "verify", binarySha256, previousEvidence: repeat, draftReport: parse(repair) });
  assert.equal(parseEvidenceLocator(body).verify, "incomplete");
  assert.deepEqual(parseEvidenceLocator(body).open_finding, other);
});

test("suite identity keeps unnamed evidence separate from named failures", () => {
  const legacy = { ...computeFinding, suite: null };
  const draftReport = parse({ ...repair, previous_finding: null,
    compute: { status: "over_budget", worst_case: "withdraw", budget_cu: 80, candidate_cu: 90 } });
  const saved = parseEvidenceLocator(formatComment({ kind: "failed", failedStage: "verify",
    binarySha256, draftReport, commitSha: "def1234", previousEvidence: { runs: 1, open_finding: legacy } }));
  assert.deepEqual(saved.open_finding, legacy);
  assert.deepEqual(saved.other_open_findings, [{ ...computeFinding, budget_cu: 80, commit: "def1234" }]);
  const retry = parse({ ...repair, compute: { status: "within_budget", candidate_cu: 80, budget_cu: 80 } });
  const after = parseEvidenceLocator(formatComment({ kind: "verify", binarySha256, draftReport: retry, previousEvidence: saved }));
  assert.equal(after.verify, "incomplete");
  assert.deepEqual(after.open_finding, legacy);
  assert.deepEqual(after.other_open_findings, []);
});

test("suite identity requires named evidence on both sides of a historical repair", () => {
  const unnamed = parse({ ...repair, suite: null });
  assert.doesNotMatch(formatComment({ kind: "verify", binarySha256, draftReport: unnamed }), /Fixed ·|is now resolved/);
  for (const [savedSuite, suite] of [[undefined, "vault"], ["vault", undefined], [null, null], [null, "  "]]) {
    const prior = { ...computeFinding, suite: savedSuite };
    const previousEvidence = parseEvidenceLocator(`<!-- draft-evidence-v1 ${JSON.stringify({ open_finding: prior })} -->`);
    const draftReport = parse({ ...repair, suite, compute: { status: "within_budget", candidate_cu: 95, budget_cu: 100 } });
    const body = formatComment({ kind: "verify", binarySha256, draftReport, previousEvidence });
    const saved = parseEvidenceLocator(body);
    assert.equal(saved.verify, "incomplete");
    assert.deepEqual(saved.open_finding, previousEvidence.open_finding);
    assert.doesNotMatch(body, /Fixed ·|is now resolved/);
  }
});

test("suite identity preserves behavior, compute and LiteSVM findings with the same case", () => {
  const lite = { case: "withdraw", source: "litesvm", commit: "bbc1234", suite: null, kind: null, total: null };
  const other = { ...computeFinding, suite: "vault-v2", budget_cu: 80, commit: "ccc1234" };
  const prior = { runs: 2, open_finding: openFinding, other_open_findings: [computeFinding, other, lite] };
  const run = (previousEvidence, raw, testReceipt) => parseEvidenceLocator(formatComment({
    kind: "verify", binarySha256, previousEvidence, draftReport: raw && parse(raw), testReceipt,
  }));
  const behaviorFixed = run(prior, repair);
  assert.deepEqual(behaviorFixed.open_finding, computeFinding);
  assert.deepEqual(behaviorFixed.other_open_findings, [other, lite]);
  const computeFixed = run(behaviorFixed, { ...repair, compute: { status: "within_budget", candidate_cu: 100, budget_cu: 100 } });
  assert.deepEqual(computeFixed.open_finding, other);
  assert.deepEqual(computeFixed.other_open_findings, [lite]);
  const liteFixed = run(computeFixed, null, {
    has_baseline: true, summary: { status: "clean", fixed_count: 1 },
    binary_check: { status: "loaded_and_invoked", expected_sha256: binarySha256 },
    fixed: [{ test: "withdraw" }],
  });
  assert.deepEqual(liteFixed.open_finding, other);
  assert.deepEqual(liteFixed.other_open_findings, []);
  const fixed = run(liteFixed, { ...repair, suite: "vault-v2", compute: { status: "within_budget", candidate_cu: 80, budget_cu: 80 } });
  assert.equal(fixed.verify, "passed");
  assert.equal(fixed.open_finding, null);
});

test("repair history unavailable suppresses report and LiteSVM fixes without hiding failures", () => {
  const testReceipt = { has_baseline: true, summary: { status: "clean", fixed_count: 1 },
    binary_check: { status: "loaded_and_invoked", expected_sha256: binarySha256 }, fixed: [{ test: "withdraw" }] };
  for (const evidence of [{ draftReport: parse(repair) }, { testReceipt }]) {
    const input = { kind: "verify", binarySha256, ...evidence };
    const body = formatComment({ ...input, historyUnavailable: true });
    assert.equal(parseEvidenceLocator(body).verify, "incomplete");
    assert.match(body, /PR history unavailable/i);
    assert.doesNotMatch(body, /Fixed ·|Withdrawal repaired|All balances match|is now resolved|1 resolved/);
    assert.match(formatComment(input), /^## Draft · Fixed/m);
  }
  const failed = formatComment({ kind: "failed", failedStage: "verify", historyUnavailable: true,
    binarySha256, draftReport: parse({ ...repair, checks: { failed: 1 } }) });
  assert.equal(parseEvidenceLocator(failed).verify, "failed");
  assert.doesNotMatch(failed, /Fixed ·|is now resolved/);
});

test("finding overflow counts distinct failures and keeps the first five budgets and commits", () => {
  const five = Array.from({ length: 5 }, (_, i) => ({
    ...computeFinding, suite: "vault-" + i, budget_cu: 100 + i, commit: "abc123" + i,
  }));
  const full = { open_finding: five[0], other_open_findings: five.slice(1) };
  const failure = (suite, previousEvidence) => parseEvidenceLocator(formatComment({
    kind: "failed", failedStage: "verify", binarySha256, previousEvidence, commitSha: "def1234",
    draftReport: parse({ ...repair, suite, previous_finding: null,
      compute: { status: "over_budget", worst_case: "withdraw", budget_cu: 150, candidate_cu: 160 } }),
  }));
  const duplicate = failure("vault-4", full);
  assert.ok(!duplicate.finding_overflow);
  const sixth = failure("vault-5", duplicate);
  assert.deepEqual([sixth.open_finding, ...sixth.other_open_findings], five);
  assert.equal(sixth.finding_overflow, true);
  const closed = parseEvidenceLocator(formatComment({ kind: "closed", previousEvidence: sixth }));
  assert.deepEqual([closed.open_finding, ...closed.other_open_findings], five);
  assert.equal(closed.finding_overflow, true);
  const oversized = { ...full, other_open_findings: [...five.slice(1), openFinding] };
  const parsed = parseEvidenceLocator("<!-- draft-evidence-v1 " + JSON.stringify(oversized) + " -->");
  assert.equal(parsed.other_open_findings.length, 4);
  assert.equal(parsed.finding_overflow, true);
});

test("finding overflow also detects two simultaneous failures competing for the last slot", () => {
  const prior = Array.from({ length: 4 }, (_, i) => ({ ...openFinding, suite: "old-" + i }));
  const body = formatComment({ kind: "failed", failedStage: "verify", binarySha256,
    previousEvidence: { open_finding: prior[0], other_open_findings: prior.slice(1) },
    draftReport: parse({ ...conflict, previous_finding: null, behavior: { ...conflict.behavior, status: "failed" },
      compute: { status: "over_budget", worst_case: "withdraw", budget_cu: 100, candidate_cu: 130 } }),
  });
  const saved = parseEvidenceLocator(body);
  assert.equal(saved.verify, "failed");
  assert.equal(saved.other_open_findings.length, 4);
  assert.equal(saved.finding_overflow, true);
  assert.match(body, /Finding history incomplete/);
});

test("finding overflow survives skipped runs, closure, clean checks and LiteSVM fixes", () => {
  let previousEvidence = { finding_overflow: true };
  for (const [input, status] of [
    [{ draftReport: parse({ ...repair, status: "skipped", previous_finding: null }) }, "skipped"],
    [{ kind: "closed", recoveredSol: "1" }, null],
    [{ draftReport: parse({ ...repair, checks: { passed: 100 } }) }, "incomplete"],
    [{ verifyCmdRan: true, verifyCmdOk: true }, "incomplete"],
    [{ testReceipt: { summary: { status: "clean", fixed_count: 1 },
      binary_check: { status: "loaded_and_invoked", expected_sha256: binarySha256 } } }, "incomplete"],
    [{ testReceipt: { summary: { status: "observations", observation_count: 1 } } }, "incomplete"],
  ]) {
    const body = formatComment({ kind: "verify", binarySha256, previousEvidence, ...input });
    previousEvidence = parseEvidenceLocator(body);
    assert.equal(previousEvidence.verify, status);
    assert.equal(previousEvidence.finding_overflow, true);
    assert.doesNotMatch(body, /Fixed ·|Verification passed|Withdrawal repaired|All balances match|is now resolved/);
    assert.match(body, /Finding history incomplete/);
    assert.match(body, /Recover every failed case and original budget/);
  }
});

test("finding overflow control allows five independently proven repairs with complete history", () => {
  const five = Array.from({ length: 5 }, (_, i) => ({ ...computeFinding, suite: "vault-" + i }));
  let previousEvidence = { open_finding: five[0], other_open_findings: five.slice(1) };
  for (const [i, finding] of five.entries()) {
    const body = formatComment({ kind: "verify", binarySha256, previousEvidence,
      draftReport: parse({ ...repair, headline: null, suite: finding.suite,
        compute: { status: "within_budget", worst_case: "withdraw", budget_cu: 100, candidate_cu: 100 } }),
    });
    previousEvidence = parseEvidenceLocator(body);
    assert.ok(!previousEvidence.finding_overflow);
    assert.equal(previousEvidence.verify, i === 4 ? "passed" : "incomplete");
    if (i === 4) assert.match(body, /^## Draft · Fixed/m);
  }
});

test("an overrun marked still_failing for the same case keeps its measured limit", () => {
  const raw = { ...repair, checks: { passed: 1, total: 1 },
    previous_finding: { ...repair.previous_finding, status: "still_failing" },
    compute: { status: "within_budget", worst_case: "withdraw", budget_cu: 100, candidate_cu: 150 } };
  for (const draftReport of [parse(raw), raw]) {
    const body = formatComment({ kind: "failed", failedStage: "verify", binarySha256, draftReport, commitSha: "def1234" });
    const previousEvidence = parseEvidenceLocator(body);
    assert.equal(previousEvidence.verify, "failed");
    assert.deepEqual(previousEvidence.open_finding, computeFinding);
    assert.match(body, /Over budget/);
    assert.doesNotMatch(body, /Within budget/);
    const retry = formatComment({ kind: "verify", binarySha256, previousEvidence,
      draftReport: parse({ ...repair, compute: { status: "within_budget", candidate_cu: 110, budget_cu: 120 } }) });
    assert.equal(parseEvidenceLocator(retry).verify, "incomplete");
    assert.doesNotMatch(retry, /Fixed ·|is now resolved/);
  }
});

test("a simultaneous behavior failure cannot hide a budget overrun from the next review", () => {
  for (const failedCase of ["deposit", "withdraw"]) {
    const body = formatComment({ kind: "failed", failedStage: "verify", binarySha256, commitSha: "abc1234",
      draftReport: parse({ ...repair, previous_finding: null,
        behavior: { status: "failed", first_difference: { case: failedCase } },
        compute: { status: "over_budget", worst_case: "withdraw", budget_cu: 100, candidate_cu: 150 } }) });
    const previousEvidence = parseEvidenceLocator(body);
    assert.equal(previousEvidence.verify, "failed");
    assert.equal(previousEvidence.open_finding.kind, "behavior");
    assert.deepEqual(previousEvidence.other_open_findings, [computeFinding]);
    const retry = formatComment({ kind: "verify", binarySha256, previousEvidence,
      draftReport: parse({ ...repair, previous_finding: { status: "resolved", case: failedCase } }) });
    const pending = parseEvidenceLocator(retry);
    assert.equal(pending.verify, "incomplete");
    assert.deepEqual(pending.open_finding, computeFinding);
    const fixed = formatComment({ kind: "verify", binarySha256, previousEvidence: pending,
      draftReport: parse({ ...repair, compute: { status: "within_budget", budget_cu: 100, candidate_cu: 95 } }) });
    assert.match(fixed, /^## Draft · Fixed/m);
    assert.equal(parseEvidenceLocator(fixed).open_finding, null);
  }
});

test("compute history preserves the original budget through other failures and repeat overruns", () => {
  const review = (budget_cu, previousEvidence, commitSha) => parseEvidenceLocator(formatComment({
    kind: "failed", failedStage: "verify", binarySha256, previousEvidence, commitSha,
    draftReport: parse({ ...repair, previous_finding: null,
      compute: { status: "over_budget", worst_case: "withdraw", budget_cu, candidate_cu: 150 } }),
  }));
  const other = { ...openFinding, case: "deposit" };
  const first = review(100, { runs: 1, open_finding: other }, openFinding.commit);
  assert.deepEqual(first.other_open_findings, [computeFinding]);
  const repeated = review(120, first, "def1234");
  assert.deepEqual(repeated.other_open_findings, [computeFinding]);
  assert.deepEqual(repeated.open_finding, other);
  assert.equal(review(0, null, openFinding.commit).open_finding.budget_cu, 0);
});

test("a budget repair requires measured CU within the original and current budgets", () => {
  const render = (compute, previous = computeFinding) => formatComment({
    kind: "verify", binarySha256, draftReport: parse({ ...repair, compute }),
    previousEvidence: { runs: 1, open_finding: previous },
  });
  const atLimit = { status: "within_budget", budget_cu: 100, candidate_cu: 100 };
  for (const compute of [
    { status: "within_budget" }, { status: "unchanged", budget_cu: 100, max_delta_cu: 0 },
    { status: "within_budget", budget_cu: 100 },
    { status: "improved", baseline_cu: 150, candidate_cu: 90 },
    { ...atLimit, candidate_cu: 101, budget_cu: 120 },
  ]) {
    const body = render(compute);
    const saved = parseEvidenceLocator(body);
    assert.equal(saved.verify, "incomplete", JSON.stringify(compute));
    assert.deepEqual(saved.open_finding, computeFinding);
    assert.match(body, /original budget of 100 CU/i);
    assert.doesNotMatch(body, /Fixed ·|is now resolved|Withdrawal repaired/);
    if (compute.candidate_cu === 101) assert.match(body, /101 CU/);
    if (compute.candidate_cu == null) assert.doesNotMatch(body, /Within budget/);
  }
  for (const [candidate_cu, budget_cu] of [[100, 100], [95, 120], [90, 90], [0, 0]]) {
    const fixed = render({ ...atLimit, candidate_cu, budget_cu });
    assert.match(fixed, /^## Draft · Fixed/m);
    assert.equal(parseEvidenceLocator(fixed).open_finding, null);
  }
  const zero = { ...computeFinding, budget_cu: 0 };
  assert.match(render({ ...atLimit, candidate_cu: 0, budget_cu: 0 }, zero), /^## Draft · Fixed/m);
  assert.equal(parseEvidenceLocator(render({ ...atLimit, candidate_cu: 1 }, zero)).verify, "incomplete");
  assert.equal(parseEvidenceLocator(render({ ...atLimit, budget_cu: 99 })).verify, "failed");
});

test("missing or invalid historical budgets cannot be replaced by a later limit", () => {
  for (const budget_cu of [undefined, null, -1, 1.5, "100", Number.MAX_SAFE_INTEGER + 1]) {
    const locator = { runs: 1, open_finding: { ...computeFinding, budget_cu } };
    const previousEvidence = parseEvidenceLocator(`<!-- draft-evidence-v1 ${JSON.stringify(locator)} -->`);
    const body = formatComment({ kind: "verify", binarySha256, previousEvidence,
      draftReport: parse({ ...repair, compute: { status: "within_budget", budget_cu: 100, candidate_cu: 0 } }) });
    const saved = parseEvidenceLocator(body);
    assert.equal(saved.verify, "incomplete");
    assert.equal(saved.open_finding.case, "withdraw");
    assert.equal(saved.open_finding.budget_cu, undefined);
    assert.match(body, /original budget is unavailable/i);
  }
});

for (const [status, corrected] of [["unchanged", 100], ["improved", 90]]) {
  test(`an increase labeled ${status} cannot prove a repair`, () => {
    const compute = { status, baseline_cu: 100, candidate_cu: 110, budget_cu: 120 };
    const raw = { ...repair, compute };
    const draftReport = parse(raw);
    assert.equal(draftReport.reported_status, "passed");
    assert.equal(draftReport.status, "incomplete");
    for (const report of [raw, draftReport]) {
      const result = reconcileVerification({ draftReport: report, binarySha256, verifyCmdRan: true });
      assert.equal(result.verifyStatus, "incomplete");
      assert.equal(result.verifyActionStatus, "incomplete");
      assert.equal(result.blocking, false);
    }
    for (const previousEvidence of [null, { runs: 1, open_finding: computeFinding }]) {
      const input = { kind: "verify", binarySha256, verifyCmdRan: true, previousEvidence };
      const body = formatComment({ ...input, draftReport });
      assert.match(body, /^## Draft · Verification incomplete$/m);
      assert.match(body, /Conflicting CU data · 100 → 110 CU/);
      assert.doesNotMatch(body, /Fixed ·|is now resolved|Withdrawal repaired|All balances match/);
      const saved = parseEvidenceLocator(body);
      assert.equal(saved.verify, "incomplete");
      assert.deepEqual(saved.open_finding, previousEvidence?.open_finding ?? null);

      const control = parse({ ...raw, compute: { ...compute, candidate_cu: corrected } });
      const fixed = formatComment({ ...input, draftReport: control, previousEvidence: saved });
      assert.match(fixed, /^## Draft · Fixed · Withdrawal repaired$/m);
      assert.equal(parseEvidenceLocator(fixed).open_finding, null);
    }
  });
}

test("contradictory CU labels cannot override failures, changes or incomplete coverage", () => {
  for (const compute of [
    { status: "unchanged", baseline_cu: 100, candidate_cu: 100, max_delta_cu: -1 },
    { status: "unmeasured", baseline_cu: 100, candidate_cu: 110 },
    { status: "unmeasured", candidate_cu: 0 },
    { status: "improved", baseline_cu: 100, candidate_cu: 100 },
  ]) {
    for (const [fields, expected] of [
      [{}, "incomplete"],
      [{ status: "changed" }, "changed"],
      [{ checks: { skipped: 1 } }, "skipped"],
      [{ checks: { failed: 1 } }, "failed"],
    ]) {
      const draftReport = parse({ ...repair, compute, ...fields });
      const input = { kind: "verify", binarySha256, draftReport };
      const result = reconcileVerification(input);
      assert.equal(result.verifyStatus, expected);
      assert.equal(result.blocking, expected === "failed");
      const body = formatComment(input);
      assert.match(body, /Conflicting CU data/);
      assert.doesNotMatch(body, /Fixed ·|Withdrawal repaired|All balances match|## Draft · Compute changed/);
    }
  }
  const over = parse({ ...repair, compute: { status: "improved", baseline_cu: 100, candidate_cu: 110, budget_cu: 105 } });
  assert.equal(over.status, "failed");
  assert.equal(reconcileVerification({ draftReport: over, binarySha256 }).blocking, true);
});

test("a separate successful check cannot clear prior findings while report evidence conflicts", () => {
  const testReceipt = {
    has_baseline: true,
    summary: { status: "clean", fixed_count: 1 },
    binary_check: { status: "loaded_and_invoked", expected_sha256: binarySha256 },
    fixed: [{ test: "withdraw" }],
  };
  const history = { suite: null, total: null, kind: null, commit: "abc1234" };
  const previousEvidence = {
    runs: 1,
    open_finding: { ...history, source: "litesvm", case: "withdraw" },
    other_open_findings: [{ ...history, source: "verify_cmd", case: "verify_cmd" }],
  };
  const input = { kind: "verify", verifyCmdRan: true, binarySha256, testReceipt };
  for (const raw of [conflict, { ...repair, compute: { status: "unchanged", max_delta_cu: 2 } }]) {
    const draftReport = parse(raw);
    const body = formatComment({ ...input, draftReport, previousEvidence });
    const saved = parseEvidenceLocator(body);
    assert.equal(saved.verify, "incomplete");
    assert.deepEqual(saved.open_finding, previousEvidence.open_finding);
    assert.deepEqual(saved.other_open_findings, previousEvidence.other_open_findings);
    assert.doesNotMatch(body, /Fixed ·|is now resolved|1 resolved/);
    assert.doesNotMatch(formatComment({ ...input, draftReport }), /Fixed ·|is now resolved|1 resolved/);
  }
  const control = formatComment({ ...input, draftReport: parse(repair), previousEvidence });
  assert.match(control, /^## Draft · Fixed/m);
  assert.match(control, /1 resolved/);
  assert.equal(parseEvidenceLocator(control).open_finding, null);
});

test("malformed evidence is rejected before a repair can be evaluated", () => {
  for (const [fields, reason] of [
    [{ checks: { passed: -1 } }, /non-negative safe integers/],
    [{ checks: { passed: 1, changed: 1, total: 1 } }, /checks.total/],
    [{ behavior: { status: "matched", first_difference: {} } }, /first_difference.case/],
    [{ behavior: { status: "matched", first_difference: "withdraw" } }, /must be an object/],
    [{ compute: { status: "improved", candidate_cu: 0.5 } }, /safe integers/],
    [{ previous_finding: { status: "resolved", commit: "invalid" } }, /previous_finding.commit/],
    [{ findings: Array(11).fill({ severity: "error", title: "error" }) }, /at most 10/],
  ]) {
    const result = parseDraftReport({ ...repair, ...fields });
    assert.equal(result.ok, false);
    assert.match(result.error, reason);
  }
});

test("parseDraftReport enforces fail-closed status and sanitizes untrusted text", () => {
  const spoofed = parseDraftReport({
    schema: "0tx.draft.report.v1",
    suite: "launchpad-verify",
    status: "passed",
    headline: "::error::spoofed [link](https://evil.example)",
    checks: { passed: 11, failed: 1, skipped: 0, total: 12 },
    compute: { status: "over_budget", baseline_cu: 1200, candidate_cu: 2500, budget_cu: 2000 },
    reproduce: { command: "python3 verify.py --case `id`" },
  });
  assert.equal(spoofed.ok, true);
  assert.equal(spoofed.report.status, "failed");
  assert.doesNotMatch(spoofed.report.headline, /::error::/);
  assert.doesNotMatch(spoofed.report.reproduce.command, /`/);

  const changed = parseDraftReport({
    schema: "0tx.draft.report.v1",
    status: "passed",
    behavior: { status: "changed", first_difference: { case: "fee_round", expected: "5594", observed: "5593" } },
  });
  assert.equal(changed.ok, true);
  assert.equal(changed.report.status, "changed");

  const mismatched = evaluateDraftReport(
    parseDraftReport({ schema: "0tx.draft.report.v1", status: "passed", binary_sha256: "a".repeat(64) }).report,
    "b".repeat(64),
  );
  assert.equal(mismatched.binaryMatch, "mismatch");
  assert.equal(mismatched.effectiveStatus, "incomplete");

  assert.equal(parseDraftReport({ schema: "wrong", status: "passed" }).ok, false);
  assert.equal(parseDraftReport({ schema: "0tx.draft.report.v1", status: "passed", binary_sha256: "not-hex" }).ok, false);
});

test("a zero max CU delta names its transaction without implying zero compute used", () => {
  const { report } = parseDraftReport({
    schema: "0tx.draft.report.v1",
    status: "changed",
    compute: { status: "improved", baseline_cu: 225264, candidate_cu: 198259, max_delta_cu: 0, worst_case: "tx-42" },
  });
  const comment = formatComment({ kind: "verify", draftReport: report });
  assert.match(comment, /225,264 → 198,259 CU \(-12\.0%\) · max Δ 0 CU on `tx-42`/);
});

test("a compute heading needs measured change and matched behavior on this candidate", () => {
  const hash = "a".repeat(64);
  const compute = { status: "within_budget", baseline_cu: 100, candidate_cu: 110, budget_cu: 120 };
  const render = (fields) => {
    const parsed = parseDraftReport({
      schema: "0tx.draft.report.v1", status: "changed", binary_sha256: hash,
      checks: { passed: 2 }, behavior: { status: "matched" }, compute, ...fields,
    });
    assert.equal(parsed.ok, true);
    return formatComment({ kind: "verify", binarySha256: hash, draftReport: parsed.report });
  };
  assert.match(render({}), /^## Draft · Compute changed$/m);
  assert.match(render({ compute: { ...compute, candidate_cu: 100, max_delta_cu: 8 } }), /^## Draft · Compute changed$/m);
  assert.match(render({ compute: { status: "improved", baseline_cu: 100, candidate_cu: 80 } }), /^## Draft · Compute changed$/m);
  const behaviorChange = render({ behavior: { status: "changed" } });
  assert.match(behaviorChange, /^## Draft · Behavior changed · review required$/m);
  assert.doesNotMatch(behaviorChange, /0 cases changed/);
  assert.match(render({ checks: { changed: 1 } }), /Conflicting behavior evidence/);
  assert.match(render({ compute: { ...compute, status: "unchanged" } }), /Conflicting CU data/);
  assert.match(render({ binary_sha256: "b".repeat(64) }), /Verification inconclusive · binary mismatch/);
  assert.match(render({ status: "passed" }), /^## Draft · Verification passed$/m);
  assert.match(render({ checks: { passed: 1, skipped: 1 } }), /^## Draft · Verification incomplete$/m);
  for (const fields of [
    { binary_sha256: null }, { behavior: null }, { behavior: { status: "unchecked" } },
    { behavior: { status: "matched", first_difference: { case: "deposit" } } },
    { checks: null }, { checks: { changed: 1 } }, { compute: null },
    { compute: { status: "improved" } }, { compute: { status: "within_budget", candidate_cu: 10 } },
    { compute: { ...compute, candidate_cu: 100, max_delta_cu: 0 } },
    { compute: { ...compute, status: "unchanged" } }, { compute: { ...compute, status: "unmeasured" } },
    { compute: { ...compute, status: "improved" } },
  ]) {
    const body = render(fields);
    assert.match(body, /^## Draft · Changes need review$/m, JSON.stringify(fields));
    assert.doesNotMatch(body, /Behavior changed|Compute changed/i);
  }
});

test("parseExamples validates single and multi-instruction IDL targets and rejects spoofed queries", () => {
  const singleIdl = { instructions: [{ name: "read_byte" }] };
  const single = parseExamples("Try index 3 | index=3\nTry index 0 | index=0", singleIdl);
  assert.deepEqual(single.warnings, []);
  assert.deepEqual(single.examples, [
    { label: "Try index 3", query: "index=3" },
    { label: "Try index 0", query: "index=0" },
  ]);

  const multiIdl = { instructions: [{ name: "buy" }, { name: "graduate" }] };
  const multi = parseExamples(
    "Try buy (1 SOL) | ix=buy&amount=1000\nMissing ix | amount=5\nUnknown ix | ix=nope&a=1\nTry graduate | ix=graduate",
    multiIdl,
  );
  assert.deepEqual(multi.examples, [
    { label: "Try buy (1 SOL)", query: "ix=buy&amount=1000" },
    { label: "Try graduate", query: "ix=graduate" },
  ]);
  assert.equal(multi.warnings.length, 2);

  const noIdl = parseExamples("Try 1 | x=1", null);
  assert.deepEqual(noIdl.examples, []);
  assert.equal(noIdl.warnings.length, 1);
});
