// Strict validation, sanitization, and fail-closed evaluation for optional
// `0tx.draft.report.v1` verification reports and PR simulation examples.

import { runtimeReview } from "./runtime-review.mjs";

export const DRAFT_REPORT_SCHEMA = "0tx.draft.report.v1";
export const MAX_REPORT_BYTES = 256 * 1024;

const SHA256_RE = /^[0-9a-f]{64}$/i;
const COMMIT_RE = /^[0-9a-f]{7,40}$/i;
const PARAM_KEY_RE = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/;
const REPORT_STATUSES = new Set(["passed", "changed", "failed", "incomplete", "skipped"]);
const BEHAVIOR_STATUSES = new Set(["matched", "changed", "failed", "incomplete", "unchecked"]);
const COMPUTE_STATUSES = new Set(["improved", "within_budget", "over_budget", "unchanged", "unmeasured"]);
const SEVERITIES = new Set(["error", "warn", "info"]);
const PREV_STATUSES = new Set(["resolved", "still_failing"]);

const isObj = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);

/** Single-line plain text stripped of control chars and GitHub workflow command prefixes. */
export function cleanText(value, maxLen = 200) {
  if (typeof value !== "string") return null;
  const s = value
    .replace(/[\x00-\x1f\x7f]/g, " ")
    .replace(/\s+/g, " ")
    .replace(/::\s*(error|warning|notice|debug|add-mask|stop-commands)::/gi, "")
    .trim();
  return s ? s.slice(0, maxLen) : null;
}

/** Escapes characters that could spoof Markdown links, tables, or inline HTML. */
export function escapeMd(text) {
  return String(text ?? "")
    .replace(/[\x00-\x1f\x7f]/g, " ")
    .replace(/([\\`*_[\]<>|])/g, "\\$1");
}

/** Formats a shell/repro command safely inside inline backticks. */
export function cleanCode(value, maxLen = 240) {
  const s = cleanText(value, maxLen);
  if (!s) return null;
  return s.replace(/`+/g, "'");
}

function optNonNegInt(v) {
  if (v === undefined || v === null) return null;
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0) return undefined;
  return v;
}

function optSignedInt(v) {
  if (v === undefined || v === null) return null;
  if (typeof v !== "number" || !Number.isSafeInteger(v)) return undefined;
  return v;
}

function parseChecks(raw) {
  if (raw == null) return { ok: true, value: null };
  if (!isObj(raw)) return { ok: false, error: "Report checks must be an object." };
  const passed = optNonNegInt(raw.passed ?? 0);
  const failed = optNonNegInt(raw.failed ?? 0);
  const changed = optNonNegInt(raw.changed ?? 0);
  const skipped = optNonNegInt(raw.skipped ?? 0);
  const total = optNonNegInt(raw.total);
  if ([passed, failed, changed, skipped, total].some((v) => v === undefined)) {
    return { ok: false, error: "Report checks counts must be non-negative safe integers." };
  }
  const counted = passed + failed + changed + skipped;
  if (total !== null && total < counted) {
    return { ok: false, error: "Report checks.total cannot be smaller than the sum of check outcomes." };
  }
  const checks = { passed, failed, changed, skipped, total: total ?? counted };
  return { ok: true, value: checks };
}

function parseBehavior(raw) {
  if (raw == null) return { ok: true, value: null };
  if (!isObj(raw)) return { ok: false, error: "Report behavior must be an object." };
  if (typeof raw.status !== "string" || !BEHAVIOR_STATUSES.has(raw.status)) {
    return { ok: false, error: "Invalid behavior.status." };
  }
  let firstDifference = null;
  if (raw.first_difference !== undefined && raw.first_difference !== null) {
    if (!isObj(raw.first_difference)) {
      return { ok: false, error: "Report behavior.first_difference must be an object." };
    }
    const caseName = cleanText(raw.first_difference.case, 120);
    if (!caseName) return { ok: false, error: "behavior.first_difference.case is required." };
    firstDifference = {
      case: caseName,
      expected: cleanText(raw.first_difference.expected, 160),
      observed: cleanText(raw.first_difference.observed, 160),
      impact: cleanText(raw.first_difference.impact, 180),
    };
  }
  const behavior = {
    status: raw.status,
    summary: cleanText(raw.summary, 240),
    first_difference: firstDifference,
  };
  return { ok: true, value: behavior };
}

function parseCompute(raw) {
  if (raw == null) return { ok: true, value: null };
  if (!isObj(raw)) return { ok: false, error: "Report compute must be an object." };
  if (typeof raw.status !== "string" || !COMPUTE_STATUSES.has(raw.status)) {
    return { ok: false, error: "Invalid compute.status." };
  }
  const baselineCu = optNonNegInt(raw.baseline_cu);
  const candidateCu = optNonNegInt(raw.candidate_cu);
  const maxDeltaCu = optSignedInt(raw.max_delta_cu);
  const budgetCu = optNonNegInt(raw.budget_cu);
  if ([baselineCu, candidateCu, maxDeltaCu, budgetCu].some((v) => v === undefined)) {
    return { ok: false, error: "Report compute CU values must be safe integers." };
  }
  const compute = {
    status: raw.status,
    summary: cleanText(raw.summary, 240),
    baseline_cu: baselineCu,
    candidate_cu: candidateCu,
    max_delta_cu: maxDeltaCu,
    budget_cu: budgetCu,
    worst_case: cleanText(raw.worst_case, 80),
  };
  if (exceedsBudget(compute)) compute.status = "over_budget";
  return { ok: true, value: compute };
}

function parsePreviousFinding(raw) {
  if (raw == null) return { ok: true, value: null };
  if (!isObj(raw)) return { ok: false, error: "Report previous_finding must be an object." };
  if (typeof raw.status !== "string" || !PREV_STATUSES.has(raw.status)) {
    return { ok: false, error: 'previous_finding.status must be "resolved" or "still_failing".' };
  }
  let commit = null;
  if (raw.commit !== undefined && raw.commit !== null && raw.commit !== "") {
    if (typeof raw.commit !== "string" || !COMMIT_RE.test(raw.commit.trim())) {
      return { ok: false, error: "previous_finding.commit must be 7-40 hex characters." };
    }
    commit = raw.commit.trim().toLowerCase();
  }
  const previousFinding = {
    status: raw.status,
    case: cleanText(raw.case, 120),
    commit,
  };
  return { ok: true, value: previousFinding };
}

export function parseDraftReport(raw) {
  if (!isObj(raw)) return { ok: false, error: "Report must be a JSON object." };
  if (raw.schema !== DRAFT_REPORT_SCHEMA) {
    return { ok: false, error: `Report schema must be "${DRAFT_REPORT_SCHEMA}".` };
  }
  if (typeof raw.status !== "string" || !REPORT_STATUSES.has(raw.status)) {
    return { ok: false, error: 'Report status must be "passed", "changed", "failed", "incomplete", or "skipped".' };
  }

  let binarySha256 = null;
  if (raw.binary_sha256 !== undefined && raw.binary_sha256 !== null && raw.binary_sha256 !== "") {
    if (typeof raw.binary_sha256 !== "string" || !SHA256_RE.test(raw.binary_sha256.trim())) {
      return { ok: false, error: "Report binary_sha256 must be 64 hex characters." };
    }
    binarySha256 = raw.binary_sha256.trim().toLowerCase();
  }

  let runtime;
  if (raw.suite === "SIMD-0685" && raw.runtime !== undefined) {
    runtime = isObj(raw.runtime) && runtimeReview(raw.runtime);
    if (!runtime || runtime.status !== raw.status || !binarySha256) {
      return {ok:false, error:"Runtime observations must agree with the reported status and identify the candidate."};
    }
  }

  const checks = parseChecks(raw.checks);
  if (!checks.ok) return checks;

  const behavior = parseBehavior(raw.behavior);
  if (!behavior.ok) return behavior;

  const compute = parseCompute(raw.compute);
  if (!compute.ok) return compute;

  let reproduce = null;
  if (raw.reproduce !== undefined && raw.reproduce !== null) {
    if (!isObj(raw.reproduce)) return { ok: false, error: "Report reproduce must be an object." };
    const command = cleanCode(raw.reproduce.command, 240);
    const artifact = cleanText(raw.reproduce.artifact, 120);
    if (command || artifact) reproduce = { command, artifact };
  }

  const previousFinding = parsePreviousFinding(raw.previous_finding);
  if (!previousFinding.ok) return previousFinding;

  const findings = [];
  if (raw.findings !== undefined && raw.findings !== null) {
    if (!Array.isArray(raw.findings)) return { ok: false, error: "Report findings must be an array." };
    if (raw.findings.length > 10) return { ok: false, error: "Report findings may contain at most 10 entries." };
    for (const item of raw.findings) {
      if (!isObj(item)) return { ok: false, error: "Each finding must be an object." };
      const title = cleanText(item.title, 140);
      const sev = typeof item.severity === "string" && SEVERITIES.has(item.severity) ? item.severity : null;
      if (!title || !sev) return { ok: false, error: "Each finding must have a valid severity and title." };
      findings.push({ severity: sev, title, detail: cleanText(item.detail, 240) });
    }
  }

  const limitations = [];
  if (raw.limitations !== undefined && raw.limitations !== null) {
    if (!Array.isArray(raw.limitations)) return { ok: false, error: "Report limitations must be an array." };
    for (const item of raw.limitations.slice(0, 6)) {
      const text = cleanText(item, 180);
      if (text) limitations.push(text);
    }
  }

  const report = {
    schema: DRAFT_REPORT_SCHEMA,
    suite: cleanText(raw.suite, 80),
    ...(runtime ? { runtime } : {}),
    status: raw.status,
    reported_status: raw.status,
    headline: cleanText(raw.headline, 140),
    summary: cleanText(raw.summary, 320),
    scope: cleanText(raw.scope, 180),
    binary_sha256: binarySha256,
    checks: checks.value,
    behavior: behavior.value,
    compute: compute.value,
    reproduce,
    previous_finding: previousFinding.value,
    findings,
    limitations,
  };
  report.status = reportStatus(report);
  return { ok: true, report };
}

function exceedsBudget(compute) {
  return compute?.status === "over_budget" ||
    (typeof compute?.candidate_cu === "number" && typeof compute.budget_cu === "number" &&
      compute.candidate_cu > compute.budget_cu);
}

function conflictingBehavior({ behavior, checks }) {
  if (behavior?.status === "unchecked") return Boolean(behavior.first_difference);
  return behavior?.status === "matched" && Boolean(behavior.first_difference || checks?.changed);
}

export function computeChange(compute) {
  if (!compute) return null;
  const { status, baseline_cu: baseline, candidate_cu: candidate, max_delta_cu: delta } = compute;
  const paired = baseline != null && candidate != null;
  if (status === "unmeasured" && (candidate != null || delta != null)) return "conflicting";
  if (status === "improved" && paired && candidate >= baseline) return "conflicting";
  // Equal aggregate values can still hide an individual case that changed.
  if (!(paired && candidate !== baseline) && !delta) return null;
  return status === "unchanged" ? "conflicting" : "changed";
}

export function hasConflictingEvidence(report) {
  return Boolean(report) && (conflictingBehavior(report) || computeChange(report.compute) === "conflicting");
}

// Parsing and direct evaluation must apply the same precedence to the evidence.
function reportStatus(report) {
  const { status, checks, behavior, compute, findings, previous_finding } = report;
  if (status === "failed" || checks?.failed > 0 || behavior?.status === "failed" ||
      exceedsBudget(compute) || previous_finding?.status === "still_failing" ||
      findings?.some(finding => finding.severity === "error")) return "failed";

  if (status === "incomplete" || behavior?.status === "incomplete") return "incomplete";
  if (behavior?.status === "unchecked" && (behavior.first_difference || (status === "passed" && !checks))) return "incomplete";

  const changed = status === "changed" || behavior?.status === "changed" || checks?.changed > 0;
  if (checks) {
    const ran = (checks.passed ?? 0) + (checks.failed ?? 0) + (checks.changed ?? 0);
    if (ran > 0 && (checks.skipped > 0 || ran < checks.total)) return "incomplete";
    if (ran === 0 && (checks.skipped > 0 || checks.total === 0)) return "skipped";
    if (ran === 0 && (changed || status === "passed")) return "incomplete";
  }
  if (changed) return "changed";
  if (status === "skipped") return "skipped";
  return hasConflictingEvidence(report) ? "incomplete" : status;
}

/** A stale binary makes a result inconclusive, but never softens a failure. */
export function evaluateDraftReport(report, binarySha256 = null) {
  if (!report) return null;
  let binaryMatch = "unchecked";
  if (report.binary_sha256 && binarySha256) {
    binaryMatch = report.binary_sha256 === binarySha256.toLowerCase() ? "matched" : "mismatch";
  }
  const status = reportStatus(report);
  return {
    effectiveStatus: binaryMatch === "mismatch" && status !== "failed" ? "incomplete" : status,
    binaryMatch,
    overBudget: exceedsBudget(report.compute),
    behaviorConflict: conflictingBehavior(report),
    blocking: status === "failed",
  };
}

/**
 * Honors the LiteSVM receipt's own baseline policy: with a baseline receipt, only introduced
 * confirmed regressions (blocking_count > 0) block; existing baseline findings stay nonblocking.
 */
export function isLiteSvmBlocking(testReceipt) {
  if (!testReceipt?.summary) return false;
  const s = testReceipt.summary;
  const binStatus = testReceipt.binary_check?.status;
  if (testReceipt.has_baseline) {
    const introducedConfirmed = Array.isArray(testReceipt.findings)
      ? testReceipt.findings.filter((f) => f.confidence === "confirmed" && f.regression === "introduced").length
      : 0;
    const blockingCount =
      typeof s.blocking_count === "number"
        ? Math.max(s.blocking_count, introducedConfirmed)
        : s.status === "confirmed_issues"
          ? 1
          : introducedConfirmed;
    return blockingCount > 0;
  }
  const confirmedCount = typeof s.confirmed_count === "number" ? s.confirmed_count : 0;
  const blockingCount = typeof s.blocking_count === "number" ? Math.max(s.blocking_count, confirmedCount) : confirmedCount;
  return blockingCount > 0 || s.status === "confirmed_issues" || binStatus === "not_loaded" || binStatus === "loaded_not_invoked";
}

function liteSvmStatus(receipt, failedStage) {
  const summary = receipt?.summary;
  if (!summary) return failedStage === "litesvm" ? "failed" : null;
  if (isLiteSvmBlocking(receipt)) return "failed";
  if (summary.status === "observations" || summary.observation_count > 0 || summary.confirmed_count > 0) {
    return "observations";
  }
  return "passed";
}

function combinedStatus(signals) {
  if (signals.includes("failed")) return "failed";
  if (signals.includes("incomplete")) return "incomplete";
  if (signals.includes("changed")) return "changed";
  if (signals.includes("skipped")) {
    return signals.includes("passed") || signals.includes("observations") ? "incomplete" : "skipped";
  }
  if (signals.includes("observations")) return "observations";
  return signals.includes("passed") ? "passed" : "untested";
}

export function verifyActionStatusFor(status) {
  if (status === "passed") return "verified";
  return status === "untested" ? "skipped" : status;
}

// Upload policy and the verification verdict are distinct, e.g. LiteSVM warn mode.
export function reconcileVerification({
  draftReport = null,
  binarySha256 = null,
  testReceipt = null,
  litesvmStrict = false,
  verifyCmdRan = false,
  verifyCmdOk = true,
  surfpool = null,
  eventLayout = null,
  failedStage = null,
} = {}) {
  const drEval = evaluateDraftReport(draftReport, binarySha256);
  if (failedStage === "build" || failedStage === "binary" || failedStage === "prepare") {
    return { drEval, verifyStatus: "skipped", verifyActionStatus: "skipped", blocking: false, contradiction: null };
  }

  const signals = [];
  let contradiction = null;

  if (failedStage === "report") signals.push("incomplete");

  if (verifyCmdRan) {
    if (!verifyCmdOk) {
      // A missing input can explain a nonzero exit. Only a matching report can classify it.
      const incomplete = drEval?.effectiveStatus === "incomplete" && draftReport.reported_status === "incomplete";
      if (!incomplete || drEval.binaryMatch !== "matched") signals.push("failed");
      if (drEval && drEval.effectiveStatus !== "failed" && !incomplete) {
        contradiction = `The test command exited non-zero despite report status "${drEval.effectiveStatus}"`;
      }
    } else if (surfpool && (!surfpool.calls || surfpool.calls === surfpool.failed)) {
      // A reference program may have handled every successful case.
      signals.push("incomplete");
    } else if (!drEval && failedStage !== "report") {
      signals.push("passed");
    }
  }

  if (eventLayout) {
    signals.push(eventLayout.status === "matched" ? "passed" : eventLayout.status === "mismatch" ? "failed" : "incomplete");
  }
  if (drEval) signals.push(drEval.effectiveStatus);

  const liteStatus = liteSvmStatus(testReceipt, failedStage);
  if (liteStatus) signals.push(liteStatus);
  const verifyStatus = combinedStatus(signals);
  const verifyActionStatus = verifyActionStatusFor(verifyStatus);
  const blocking =
    (verifyCmdRan && !verifyCmdOk) ||
    Boolean(eventLayout && eventLayout.status !== "matched") ||
    Boolean(drEval?.blocking) ||
    (litesvmStrict && liteStatus === "failed");
  return { drEval, verifyStatus, verifyActionStatus, blocking, contradiction };
}

/**
 * Parses opt-in multiline PR simulation examples (`Label | arg=val` or `Label | ix=buy&amount=100`).
 * Validates against the uploaded IDL instructions so broken or unsafe links are never emitted.
 */
export function parseExamples(raw, idl) {
  if (!raw || !raw.trim()) return { examples: [], warnings: [] };
  const ixs = Array.isArray(idl?.instructions) ? idl.instructions : [];
  if (!ixs.length) {
    return {
      examples: [],
      warnings: ["examples input requires an idl-path with at least one top-level instruction; skipping example links."],
    };
  }
  const ixNames = new Set(ixs.map((ix) => (typeof ix?.name === "string" ? ix.name : "")).filter(Boolean));
  const lines = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"));
  const examples = [];
  const warnings = [];
  if (lines.length > 5) warnings.push(`Showing first 5 of ${lines.length} examples.`);

  for (const line of lines.slice(0, 5)) {
    const bar = line.indexOf("|");
    const rawLabel = bar >= 0 ? line.slice(0, bar).trim() : "";
    const rawQuery = (bar >= 0 ? line.slice(bar + 1) : line).trim().replace(/^[?#]+/, "");
    if (!rawQuery) {
      warnings.push("Skipped empty example entry.");
      continue;
    }
    const params = new URLSearchParams(rawQuery);
    const clean = new URLSearchParams();
    let valid = true;
    let count = 0;
    for (const [k, v] of params.entries()) {
      if (!PARAM_KEY_RE.test(k) || /[\x00-\x1f\x7f]/.test(v) || v.length > 120) {
        valid = false;
        break;
      }
      clean.append(k, v);
      count++;
    }
    if (!valid || count === 0) {
      warnings.push(`Skipped invalid example query "${cleanText(rawQuery, 40) ?? ""}".`);
      continue;
    }
    const ix = clean.get("ix");
    if (ixs.length > 1) {
      if (!ix || !ixNames.has(ix)) {
        warnings.push(`Multi-instruction IDL requires a valid ix=<name> in example "${cleanText(rawLabel || rawQuery, 40) ?? ""}".`);
        continue;
      }
    } else if (ix && !ixNames.has(ix)) {
      warnings.push(`Unknown instruction "${cleanText(ix, 40) ?? ""}" in example; skipped.`);
      continue;
    }
    const label = cleanText(rawLabel, 64)?.replace(/[[\]|<>]/g, "") || `Try ${cleanText(rawQuery, 40) ?? "example"}`;
    examples.push({ label, query: clean.toString() });
  }
  return { examples, warnings };
}
