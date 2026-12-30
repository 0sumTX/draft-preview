// Carry unresolved findings between revisions without relying on report headlines.
import { isLiteSvmBlocking } from "./report.mjs";

export const MAX_OPEN_FINDINGS = 5;

export function liteBinaryMatchesCandidate(receipt, binarySha256) {
  if (!binarySha256) return true;
  const check = receipt?.binary_check;
  return check?.status === "loaded_and_invoked" &&
    typeof check.expected_sha256 === "string" &&
    check.expected_sha256.toLowerCase() === binarySha256.toLowerCase();
}

export function containsLiteSvmCase(findings, caseName) {
  return Array.isArray(findings) &&
    findings.some(item => item && [item.test, item.kind, item.id].includes(caseName));
}

function provesLiteSvmRepair(caseName, review) {
  const receipt = review.testReceipt;
  if (!receipt?.summary || isLiteSvmBlocking(receipt)) return false;
  if (review.previousEvidence?.binary_sha256 && !review.binarySha256) return false;
  if (!liteBinaryMatchesCandidate(receipt, review.binarySha256)) return false;
  // History may name a test shared by multiple distinct finding IDs.
  if (containsLiteSvmCase(receipt.findings, caseName)) return false;
  if (caseName === "binary_not_loaded" || caseName === "binary_not_invoked") {
    return receipt.binary_check?.status === "loaded_and_invoked";
  }
  if (caseName === "litesvm") {
    const tests = receipt.tests;
    return tests?.passed > 0 && (tests.ignored ?? 0) === 0 && (tests.skipped_targets?.length ?? 0) === 0;
  }
  return containsLiteSvmCase(receipt.fixed, caseName);
}

function provesReportRepair(review, evaluation, previous) {
  const report = review.draftReport;
  if (review.verifyCmdOk === false || evaluation?.effectiveStatus !== "passed") return false;
  const claim = report.previous_finding;
  if (claim?.status !== "resolved" || !claim.case || !report.suite) return false;
  const needsHash = review.binarySha256 || report.binary_sha256 || (previous && review.previousEvidence.binary_sha256);
  if (needsHash && evaluation.binaryMatch !== "matched") return false;
  if (report.behavior && report.behavior.status !== "matched") return false;

  const checks = report.checks;
  if (checks && !(checks.passed > 0 && checks.passed === checks.total &&
      checks.skipped === 0 && checks.failed === 0 && checks.changed === 0)) return false;
  if (!previous) return true;
  if (!checks || !sameCase(previous, { case: claim.case, suite: report.suite })) return false;
  if (previous.kind === "behavior") return report.behavior?.status === "matched";
  if (previous.kind === "compute") {
    const compute = report.compute;
    if (!["improved", "within_budget", "unchanged"].includes(compute?.status)) return false;
    // A relaxed limit cannot prove that the original overrun was repaired.
    const { candidate_cu, budget_cu } = compute;
    return [candidate_cu, budget_cu, previous.budget_cu].every(cu => Number.isSafeInteger(cu) && cu >= 0) &&
      candidate_cu <= budget_cu && candidate_cu <= previous.budget_cu;
  }
  return true;
}

function provesRepair(previous, review, evaluation) {
  if (previous.source === "litesvm") return provesLiteSvmRepair(previous.case, review);
  if (previous.source === "verify_cmd") {
    if (previous.case !== (review.surfpool ? "surfpool_test" : "verify_cmd")) return false;
    if (!review.verifyCmdRan || review.verifyCmdOk === false) return false;
    if (evaluation && evaluation.effectiveStatus !== "passed") return false;
    return !review.binarySha256 || !review.draftReport || evaluation?.binaryMatch === "matched";
  }
  return provesReportRepair(review, evaluation, previous);
}

function budgetFailure(report, commit) {
  const name = report.compute.worst_case || "compute_budget";
  const claim = report.previous_finding;
  const repeated = claim?.status === "still_failing" && claim.case === name;
  return {
    case: name, source: "report", suite: report.suite, kind: "compute", total: report.checks?.total,
    budget_cu: report.compute.budget_cu, commit: repeated ? claim.commit ?? commit : commit,
  };
}

function currentFailure(review, evaluation, commit, prior, budget) {
  const report = review.draftReport;
  const claim = report?.previous_finding;
  const finding = (kind, caseName) => ({
    case: caseName, source: "report", suite: report.suite, kind, total: report.checks?.total, commit,
  });
  if (report?.behavior?.status === "failed" && report.behavior.first_difference?.case) {
    return finding("behavior", report.behavior.first_difference.case);
  }
  if (claim?.status === "still_failing" && claim.case) {
    if (budget?.case === claim.case) return budget;
    const claimed = finding("behavior", claim.case);
    return prior.find(item => sameCase(item, claimed)) ?? { ...claimed, commit: claim.commit ?? commit };
  }
  if (budget) return budget;
  if (evaluation?.effectiveStatus === "failed") {
    const error = report.findings?.find(item => item.severity === "error");
    return finding("checks", error?.title ?? report.suite ?? "verification");
  }
  const receipt = review.testReceipt?.summary ? review.testReceipt : null;
  if (isLiteSvmBlocking(receipt) || (review.kind === "failed" && review.failedStage === "litesvm")) {
    const confirmed = receipt?.findings?.filter(item => item.confidence === "confirmed") ?? [];
    const introduced = receipt?.has_baseline && confirmed.find(item => item.regression === "introduced");
    const hit = introduced || confirmed[0];
    const total = receipt?.tests ? (receipt.tests.passed ?? 0) + (receipt.tests.failed ?? 0) : null;
    return { case: hit?.test || hit?.kind || "litesvm", source: "litesvm", total, commit };
  }
  if (!prior.length && review.verifyCmdRan && review.verifyCmdOk === false) {
    return { case: review.surfpool ? "surfpool_test" : "verify_cmd", source: "verify_cmd", commit };
  }
}

// Older history may omit the source or suite. An absent suite is never a wildcard.
function sameCase(a, b) {
  const source = a.source ?? "report";
  if (source !== (b.source ?? "report") || a.case !== b.case) return false;
  return source !== "report" || (a.suite ?? null) === (b.suite ?? null);
}

// A single case can independently fail its behavior check and its compute limit.
function sameFinding(a, b) {
  return sameCase(a, b) && (a.kind === "compute") === (b.kind === "compute");
}

export function reviewHistory(review, evaluation, verifyState, commit) {
  const history = review.previousEvidence;
  let findingOverflow = history?.finding_overflow === true;
  const prior = [];
  for (const item of [history?.open_finding, ...(history?.other_open_findings ?? [])]) {
    if (!item?.case || prior.some(entry => sameFinding(entry, item))) continue;
    if (prior.length === MAX_OPEN_FINDINGS) {
      findingOverflow = true;
      break;
    }
    prior.push(item);
  }

  const budget = evaluation?.overBudget ? budgetFailure(review.draftReport, commit) : null;
  const failure = currentFailure(review, evaluation, commit, prior, budget);
  if (failure) {
    const persistent = prior.find(item => sameFinding(item, failure));
    const open = persistent ? [...prior] : [...prior, failure];
    if (budget && !open.some(item => sameFinding(item, budget))) open.push(budget);
    return {
      open: open.slice(0, MAX_OPEN_FINDINGS), unresolved: prior.filter(item => item !== persistent), persistent,
      findingOverflow: findingOverflow || open.length > MAX_OPEN_FINDINGS,
    };
  }

  if (review.kind === "failed" || !["passed", "observations"].includes(verifyState)) {
    return { open: prior, unresolved: prior, findingOverflow };
  }
  const unresolved = prior.filter(item => !provesRepair(item, review, evaluation));
  // A report cannot prove repairs for identities and budgets that the comment could not retain.
  if (findingOverflow || unresolved.length) return { open: unresolved, unresolved, findingOverflow };

  // Without sticky history, only an explicit report claim can name a repaired case.
  const claim = review.draftReport?.previous_finding;
  const resolved = prior[0] ?? (provesReportRepair(review, evaluation, null) ? claim : null);
  return { open: [], unresolved, resolved, resolvedFromCommit: resolved?.commit ?? claim?.commit };
}
