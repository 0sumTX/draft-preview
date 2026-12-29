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

  let checks = null;
  if (raw.checks !== undefined && raw.checks !== null) {
    if (!isObj(raw.checks)) return { ok: false, error: "Report checks must be an object." };
    const passed = optNonNegInt(raw.checks.passed);
    const failed = optNonNegInt(raw.checks.failed);
    const changed = optNonNegInt(raw.checks.changed);
    const skipped = optNonNegInt(raw.checks.skipped);
    const total = optNonNegInt(raw.checks.total);
    if ([passed, failed, changed, skipped, total].some((v) => v === undefined)) {
      return { ok: false, error: "Report checks counts must be non-negative safe integers." };
    }
    const p = passed ?? 0;
    const f = failed ?? 0;
    const ch = changed ?? 0;
    const sk = skipped ?? 0;
    const t = total ?? p + f + ch + sk;
    if (t < p + f + ch + sk) {
      return { ok: false, error: "Report checks.total cannot be smaller than the sum of check outcomes." };
    }
    checks = { passed: p, failed: f, changed: ch, skipped: sk, total: t };
  }

  let behavior = null;
  if (raw.behavior !== undefined && raw.behavior !== null) {
    if (!isObj(raw.behavior)) return { ok: false, error: "Report behavior must be an object." };
    if (typeof raw.behavior.status !== "string" || !BEHAVIOR_STATUSES.has(raw.behavior.status)) {
      return { ok: false, error: "Invalid behavior.status." };
    }
    let firstDifference = null;
    if (raw.behavior.first_difference !== undefined && raw.behavior.first_difference !== null) {
      if (!isObj(raw.behavior.first_difference)) {
        return { ok: false, error: "Report behavior.first_difference must be an object." };
      }
      const caseName = cleanText(raw.behavior.first_difference.case, 120);
      if (!caseName) return { ok: false, error: "behavior.first_difference.case is required." };
      firstDifference = {
        case: caseName,
        expected: cleanText(raw.behavior.first_difference.expected, 160),
        observed: cleanText(raw.behavior.first_difference.observed, 160),
        impact: cleanText(raw.behavior.first_difference.impact, 180),
      };
    }
    behavior = {
      status: raw.behavior.status,
      summary: cleanText(raw.behavior.summary, 240),
      first_difference: firstDifference,
    };
  }

  let compute = null;
  if (raw.compute !== undefined && raw.compute !== null) {
    if (!isObj(raw.compute)) return { ok: false, error: "Report compute must be an object." };
    if (typeof raw.compute.status !== "string" || !COMPUTE_STATUSES.has(raw.compute.status)) {
      return { ok: false, error: "Invalid compute.status." };
    }
    const baselineCu = optNonNegInt(raw.compute.baseline_cu);
    const candidateCu = optNonNegInt(raw.compute.candidate_cu);
    const maxDeltaCu = optSignedInt(raw.compute.max_delta_cu);
    const budgetCu = optNonNegInt(raw.compute.budget_cu);
    if ([baselineCu, candidateCu, maxDeltaCu, budgetCu].some((v) => v === undefined)) {
      return { ok: false, error: "Report compute CU values must be safe integers." };
    }
    const computeStatus =
      candidateCu !== null && budgetCu !== null && candidateCu > budgetCu
        ? "over_budget"
        : raw.compute.status;
    compute = {
      status: computeStatus,
      summary: cleanText(raw.compute.summary, 240),
      baseline_cu: baselineCu,
      candidate_cu: candidateCu,
      max_delta_cu: maxDeltaCu,
      budget_cu: budgetCu,
      worst_case: cleanText(raw.compute.worst_case, 80),
    };
  }

  let reproduce = null;
  if (raw.reproduce !== undefined && raw.reproduce !== null) {
    if (!isObj(raw.reproduce)) return { ok: false, error: "Report reproduce must be an object." };
    const command = cleanCode(raw.reproduce.command, 240);
    const artifact = cleanText(raw.reproduce.artifact, 120);
    if (command || artifact) reproduce = { command, artifact };
  }

  let previousFinding = null;
  if (raw.previous_finding !== undefined && raw.previous_finding !== null) {
    if (!isObj(raw.previous_finding)) return { ok: false, error: "Report previous_finding must be an object." };
    if (typeof raw.previous_finding.status !== "string" || !PREV_STATUSES.has(raw.previous_finding.status)) {
      return { ok: false, error: 'previous_finding.status must be "resolved" or "still_failing".' };
    }
    let commit = null;
    if (raw.previous_finding.commit !== undefined && raw.previous_finding.commit !== null && raw.previous_finding.commit !== "") {
      if (typeof raw.previous_finding.commit !== "string" || !COMMIT_RE.test(raw.previous_finding.commit.trim())) {
        return { ok: false, error: "previous_finding.commit must be 7-40 hex characters." };
      }
      commit = raw.previous_finding.commit.trim().toLowerCase();
    }
    previousFinding = {
      status: raw.previous_finding.status,
      case: cleanText(raw.previous_finding.case, 120),
      commit,
    };
  }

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

  // Fail-closed status reconciliation: contradictory failures block first,
  // incomplete runs stay incomplete even when observations changed, and zero/skipped checks never pass.
  const ranChecks = checks ? checks.passed + checks.failed + checks.changed : 0;
  const hasUnrunChecks = Boolean(checks && (checks.skipped > 0 || ranChecks < checks.total));
  const hasErrorFinding = findings.some((f) => f.severity === "error");
  let effectiveStatus = raw.status;
  if (
    effectiveStatus === "failed" ||
    checks?.failed > 0 ||
    behavior?.status === "failed" ||
    compute?.status === "over_budget" ||
    previousFinding?.status === "still_failing" ||
    hasErrorFinding
  ) {
    effectiveStatus = "failed";
  } else if (
    effectiveStatus === "incomplete" ||
    behavior?.status === "incomplete" ||
    (checks && ranChecks > 0 && hasUnrunChecks) ||
    (effectiveStatus === "passed" && checks && checks.total > 0 && checks.skipped === 0 && ranChecks === 0) ||
    (effectiveStatus === "passed" && behavior?.status === "unchecked" && !checks)
  ) {
    effectiveStatus = "incomplete";
  } else if (checks?.changed > 0 || behavior?.status === "changed" || effectiveStatus === "changed") {
    if (checks && ranChecks === 0) {
      effectiveStatus = checks.skipped > 0 || checks.total === 0 ? "skipped" : "incomplete";
    } else {
      effectiveStatus = "changed";
    }
  } else if (effectiveStatus === "skipped" || (checks && (checks.total === 0 || (ranChecks === 0 && checks.skipped > 0)))) {
    effectiveStatus = "skipped";
  } else {
    effectiveStatus = "passed";
  }

  return {
    ok: true,
    report: {
      schema: DRAFT_REPORT_SCHEMA,
      suite: cleanText(raw.suite, 80),
      ...(runtime ? {runtime} : {}),
      status: effectiveStatus,
      reported_status: raw.status,
      headline: cleanText(raw.headline, 140),
      summary: cleanText(raw.summary, 320),
      scope: cleanText(raw.scope, 180),
      binary_sha256: binarySha256,
      checks,
      behavior,
      compute,
      reproduce,
      previous_finding: previousFinding,
      findings,
      limitations,
    },
  };
}

/** Fail-closed alignment check between a parsed draft report and the binary hash. */
export function evaluateDraftReport(report, binarySha256 = null) {
  if (!report) return null;
  const target = binarySha256 ? binarySha256.toLowerCase() : null;
  let binaryMatch = "unchecked";
  if (report.binary_sha256 && target) {
    binaryMatch = report.binary_sha256 === target ? "matched" : "mismatch";
  }
  const overBudget =
    report.compute?.status === "over_budget" ||
    (typeof report.compute?.candidate_cu === "number" &&
      typeof report.compute?.budget_cu === "number" &&
      report.compute.candidate_cu > report.compute.budget_cu);
  const hasBlockingSignal =
    overBudget ||
    report.previous_finding?.status === "still_failing" ||
    Boolean(report.findings?.some((f) => f.severity === "error")) ||
    (report.checks?.failed ?? 0) > 0 ||
    report.behavior?.status === "failed";
  let effectiveStatus = hasBlockingSignal ? "failed" : report.status;
  if (binaryMatch === "mismatch" && effectiveStatus !== "failed") {
    effectiveStatus = "incomplete";
  }
  const blocking = effectiveStatus === "failed" || overBudget;
  return {
    effectiveStatus,
    binaryMatch,
    overBudget,
    blocking,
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

/**
 * Single conservative verdict reconciler shared by Action outputs, exit codes, and PR comments.
 * Contradictory signals (for example verify-cmd failing despite a passing report) always resolve
 * to the more conservative outcome.
 */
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
  const drEval = draftReport ? evaluateDraftReport(draftReport, binarySha256) : null;
  if (failedStage === "build" || failedStage === "binary" || failedStage === "prepare") {
    return { drEval, verifyStatus: "skipped", verifyActionStatus: "skipped", blocking: false, contradiction: null };
  }

  const signals = [];
  let contradiction = null;
  let litesvmFailed = false;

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

  if (testReceipt?.summary) {
    if (isLiteSvmBlocking(testReceipt)) {
      litesvmFailed = true;
      signals.push("failed");
    } else if (
      testReceipt.summary.status === "observations" ||
      (testReceipt.summary.observation_count ?? 0) > 0 ||
      (testReceipt.summary.confirmed_count ?? 0) > 0
    ) {
      signals.push("observations");
    } else {
      signals.push("passed");
    }
  } else if (failedStage === "litesvm") {
    litesvmFailed = true;
    signals.push("failed");
  }

  let verifyStatus = "untested";
  if (signals.length > 0) {
    const has = (s) => signals.includes(s);
    if (has("failed")) verifyStatus = "failed";
    else if (has("incomplete")) verifyStatus = "incomplete";
    else if (has("changed")) verifyStatus = "changed";
    else if (has("skipped") && (has("passed") || has("observations"))) verifyStatus = "incomplete";
    else if (has("skipped")) verifyStatus = "skipped";
    else if (has("observations")) verifyStatus = "observations";
    else if (has("passed")) verifyStatus = "passed";
  }

  // Offline verify mode never returns status=verified unless verification actually passed cleanly.
  const verifyActionStatus =
    verifyStatus === "passed"
      ? "verified"
      : verifyStatus === "untested" || verifyStatus === "skipped"
        ? "skipped"
        : verifyStatus;

  // Preserve litesvm-check: warn non-blocking behavior while keeping verifyStatus honest ("failed").
  const blocking =
    (verifyCmdRan && !verifyCmdOk) ||
    Boolean(eventLayout && eventLayout.status !== "matched") ||
    Boolean(drEval?.blocking) ||
    (litesvmStrict && litesvmFailed);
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
