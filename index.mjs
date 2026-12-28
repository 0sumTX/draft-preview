import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { createHash } from "node:crypto";
import { checkEvents, describeEvents } from "./event-source.mjs";
import { removedTests } from "./coverage.mjs";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  checkBinaryHash,
  closeLease,
  decryptLease,
  directIdentity,
  encryptLease,
  extendLease,
  formatComment,
  padBinary,
  parseEvidenceLocator,
  prepareLease,
  uploadAndWait,
  uploadIdlFile,
  uploadReceiptFile,
  upsertPrComment,
  validateLease,
  verifyProgram,
} from "./lib.mjs";
import { automaticCap, buildProgram, readWorkspaceFile } from "./program.mjs";
import { withSurfpool } from "./surfpool.mjs";
import { MAX_REPORT_BYTES, parseDraftReport, parseExamples, reconcileVerification } from "./report.mjs";

const [command] = process.argv.slice(2);
assert(["identity", "prepare", "deploy", "verify", "close", "extend"].includes(command), "usage: index.mjs identity|prepare|deploy|verify|close|extend");

const envStr = (k, fallback = "") => (process.env[k] ?? fallback).trim();
const envRaw = (k, fallback = "") => process.env[k] ?? fallback;
const envBool = (k, fallback = false) => {
  const v = envStr(k).toLowerCase();
  if (!v) return fallback;
  return v === "true" || v === "1" || v === "yes";
};
const envOptionalInt = (k) => {
  const v = envStr(k);
  if (!v) return undefined;
  const n = Number(v);
  assert(Number.isInteger(n) && n > 0, `${k} must be a positive integer`);
  return n;
};

function setOutputs(map) {
  const outPath = process.env.GITHUB_OUTPUT;
  if (!outPath) return;
  const lines = [];
  for (const [k, v] of Object.entries(map)) {
    if (v === undefined || v === null) continue;
    lines.push(`${k}=${String(v).replace(/[\r\n]+/g, " ")}`);
  }
  if (lines.length) appendFileSync(outPath, lines.join("\n") + "\n");
}

function leaseTerms(status, savedExpiry) {
  const iso = (value) => typeof value === "string" && Number.isFinite(Date.parse(value))
    ? new Date(value).toISOString() : undefined;
  const expiresAt = iso(status.expires_at) ?? savedExpiry;
  assert(expiresAt, "Draft returned no valid expiry. Check lease status before retrying.");
  const remaining = status.free_extensions_remaining;
  const freeExtensionsRemaining = Number.isSafeInteger(remaining) && remaining >= 0 ? remaining : undefined;
  return { expiresAt, freeExtensionsRemaining, nextExtensionAt: freeExtensionsRemaining > 0 ? iso(status.next_extension_at) : undefined };
}

function leaseOutputs(lease, terms) {
  return {
    "lease-id": lease.id,
    "program-id": lease.program_id,
    "expires-at": terms.expiresAt,
    "free-extensions-remaining": terms.freeExtensionsRemaining,
    "next-extension-at": terms.nextExtensionAt,
  };
}

function appendSummary(md) {
  console.log(md);
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, md + "\n\n");
  }
}

function maskSecret(secret) {
  if (process.env.GITHUB_ACTIONS === "true" && secret) {
    console.log(`::add-mask::${secret}`);
  }
}

function readEventPayload() {
  const eventPath = process.env.GITHUB_EVENT_PATH;
  if (!eventPath || !existsSync(eventPath)) return null;
  try {
    return JSON.parse(readFileSync(eventPath, "utf8"));
  } catch {
    return null;
  }
}

function runContext() {
  const ev = readEventPayload();
  const prHeadRaw = envStr("PR_HEAD_SHA") || (typeof ev?.pull_request?.head?.sha === "string" ? ev.pull_request.head.sha.trim() : "");
  const prHeadSha = /^[0-9a-f]{40}$/i.test(prHeadRaw) ? prHeadRaw.toLowerCase() : undefined;
  const commitSha = envStr("GITHUB_SHA") || prHeadSha || "";
  const repo = envStr("GITHUB_REPOSITORY");
  const server = envStr("GITHUB_SERVER_URL", "https://github.com").replace(/\/+$/, "");
  const repoUrl = repo ? `${server}/${repo}` : undefined;
  const prNumber = resolvePrNumber();
  const prUrl = repoUrl && prNumber ? `${repoUrl}/pull/${prNumber}` : undefined;
  const runId = /^\d+$/.test(envStr("GITHUB_RUN_ID")) ? envStr("GITHUB_RUN_ID") : undefined;
  const runAttempt = /^\d+$/.test(envStr("GITHUB_RUN_ATTEMPT")) ? envStr("GITHUB_RUN_ATTEMPT") : undefined;
  const runUrl = repoUrl && runId ? `${repoUrl}/actions/runs/${runId}` : undefined;
  return { commitSha, prHeadSha, repo, repoUrl, prUrl, runId, runAttempt, runUrl };
}

function readExistingLease(leaseFile, encFile, leaseKey) {
  if (leaseFile && existsSync(leaseFile)) {
    return validateLease(JSON.parse(readFileSync(leaseFile, "utf8")));
  }
  if (encFile && existsSync(encFile)) {
    assert(leaseKey, "Encrypted lease artifact found, but lease-key input is empty");
    const lease = decryptLease(readFileSync(encFile, "utf8"), leaseKey);
    maskSecret(lease.lease_secret);
    return lease;
  }
  return undefined;
}

function readWorkspaceJson(workDir, input, { maxBytes, label }) {
  const { raw } = readWorkspaceFile(workDir, input, { maxBytes, label });
  try {
    return JSON.parse(raw);
  } catch {
    // JSON.parse errors may quote a private file selected by mistake.
    throw new Error(`${label} must contain valid JSON`);
  }
}

function readIdl(workDir, input) {
  const idl = readWorkspaceJson(workDir, input, { maxBytes: 512 * 1024, label: "idl-path" });
  assert(
    Array.isArray(idl?.instructions) || Array.isArray(idl?.program?.instructions),
    "idl-path must point to an Anchor or Codama IDL with an instructions array",
  );
  return idl;
}

function readReport(workDir, input) {
  const parsed = readWorkspaceJson(workDir, input, { maxBytes: MAX_REPORT_BYTES, label: "report-path" });
  const checked = parseDraftReport(parsed);
  if (!checked.ok) throw new Error(`Invalid report-path: ${checked.error}`);
  return checked.report;
}

function resolvePrNumber() {
  const explicit = envStr("PR_NUMBER");
  if (explicit && /^\d+$/.test(explicit)) return Number(explicit);
  const ev = readEventPayload();
  const n = ev?.pull_request?.number ?? ev?.number;
  if (typeof n === "number" && n > 0) return n;
  return null;
}

async function maybeComment(reportObj, { runId = "", runAttempt = "", prHeadSha = null } = {}) {
  if (!envBool("COMMENT", true)) return null;
  const prNumber = resolvePrNumber();
  const repo = envStr("GITHUB_REPOSITORY");
  if (!prNumber || !repo) return null;

  // Keep the verdict even if GitHub fails after we read the previous evidence.
  let rendered;
  try {
    // ponytail: automatic OIDC publishing to /draft/v1/github/comment stays off until the server relay ships.
    const token = envStr("GH_TOKEN");
    if (!token) return formatComment({ ...reportObj, historyUnavailable: true });
    const result = await upsertPrComment({
      githubApiUrl: envStr("GITHUB_API_URL", "https://api.github.com"),
      repo,
      prNumber,
      token,
      runId: runId || null,
      runAttempt: runAttempt || null,
      prHeadSha: reportObj.kind === "closed" ? null : prHeadSha,
      commentScope: reportObj.commentScope,
      body: (previousEvidence) => {
        rendered = formatComment({ ...reportObj, previousEvidence });
        return rendered;
      },
    });
    if (result.action === "skipped_stale") {
      console.log(`PR comment skipped (stale: ${result.reason}). Keeping newer revision result.`);
    } else if (!result.ok) {
      console.log(
        `::warning::Skipped PR comment (${result.reason}). Grant 'pull-requests: write' permission to enable sticky preview comments.`,
      );
    } else {
      console.log(`PR comment ${result.action}: ${result.url}`);
    }
  } catch (err) {
    // Never mask the underlying build/verify/deploy error if GitHub commenting itself fails.
    console.log(`::warning::Skipped PR comment (${err instanceof Error ? err.message : String(err)}).`);
  }
  return rendered ?? formatComment({ ...reportObj, historyUnavailable: true });
}

async function publishSummaryAndComment(reportObj, commentOpts) {
  const trace = reportObj.surfpool;
  if (trace) setOutputs({
    "surfpool-invocations": trace.calls,
    "surfpool-max-cu": trace.maxCu ?? "",
  });
  const body = await maybeComment(reportObj, commentOpts) ?? formatComment(reportObj);
  appendSummary(body);
  const evidence = parseEvidenceLocator(body);
  if (trace) setOutputs({
    "surfpool-diagnosis": evidence?.diagnosis ? JSON.stringify(evidence.diagnosis) : "",
    "surfpool-contention": evidence?.contention ? JSON.stringify(evidence.contention) : "",
  });
  if (reportObj.kind !== "closed") setOutputs({"coverage-warning": Boolean(evidence?.coverageWarning)});
  if (evidence?.coverageWarning) console.log("::warning::Draft flagged a test coverage change. Review the evidence in the job summary.");
  return { body, verifyStatus: evidence?.verify ?? null };
}

const verifyActionStatusFor = (verifyStatus) =>
  verifyStatus === "passed"
    ? "verified"
    : verifyStatus === "untested" || verifyStatus === "skipped"
      ? "skipped"
      : verifyStatus;

async function main() {
  if (command === "identity") {
    const identity = await directIdentity(process.env);
    if (identity) {
      maskSecret(identity.key);
      setOutputs(identity);
    } else {
      console.log("::warning::One-off Draft preview. Each push reserves a new ID and rent returns on expiry. To reuse the program and close it on merge, grant id-token: write and actions: read in your GitHub workflow and include the closed event. You can also provide a lease-key instead of OIDC.");
    }
    return;
  }
  const apiUrl = envStr("API_URL", "https://0tx.io");
  const leaseFile = envStr("LEASE_FILE");
  const encFile = envStr("LEASE_ENC_FILE");
  const leaseKey = envStr("LEASE_KEY");

  if (command === "extend") {
    assert(/^[1-9]\d*$/.test(envStr("PR_NUMBER")), "Extending a preview requires a pull request");
    assert(leaseKey, "Extending a preview requires the original lease-key");
    const lease = readExistingLease(null, encFile, leaseKey);
    assert(lease, "No encrypted lease found for this PR. Only persistent previews can be extended here.");
    const updated = await extendLease({ apiUrl, lease });
    const terms = leaseTerms(updated);
    setOutputs({ ...leaseOutputs(lease, terms), status: "extended" });
    appendSummary(`Draft extended preview \`${lease.program_id}\` until \`${terms.expiresAt}\`.`);
    return;
  }

  const workDir = resolve(envStr("WORKING_DIRECTORY", "."));
  const buildCmd = envStr("BUILD_CMD");
  const surfpoolTest = envStr("SURFPOOL_TEST");
  const verifyCmd = surfpoolTest || envStr("VERIFY_CMD");
  const checkName = surfpoolTest ? "surfpool-test" : "verify-cmd";
  const reportPath = envStr("REPORT_PATH");
  const checkEventLayout = envRaw("EVENT_SOURCE") || envRaw("READER_IDL");
  const examplesRaw = envRaw("EXAMPLES");
  const check = envStr("LITESVM_CHECK", "off");
  let input = envStr("SO_PATH");
  const automatic = !input && !buildCmd && (command === "prepare" || command === "deploy");
  const ctx = runContext();
  if (surfpoolTest || (command === "verify" && checkEventLayout)) {
    // Prepare and close belong to the deploy review, including on build failures.
    const workspace = resolve(envStr("GITHUB_WORKSPACE") || ".");
    const scope = [envStr("GITHUB_WORKFLOW_REF").split("@")[0], envStr("GITHUB_JOB"),
      relative(workspace, workDir), input ? relative(workDir, resolve(workDir, input)) : "",
      command === "verify" ? "verify" : "deploy"];
    ctx.commentScope = createHash("sha256").update(JSON.stringify(scope)).digest("hex").slice(0, 16);
  }
  const pr = readEventPayload()?.pull_request;
  if (pr?.base?.sha && (command === "verify" || command === "deploy")) {
    ctx.removedTests = await removedTests(workDir, pr.base.sha, pr.head?.sha);
  }
  let commentPublished = false;

  async function publishFailure(details) {
    commentPublished = true;
    const { verifyStatus } = reconcileVerification({
      eventLayout: ctx.eventLayout,
      draftReport: details.draftReport ?? null,
      binarySha256: details.binarySha256 ?? null,
      testReceipt: details.testReceipt ?? null,
      litesvmStrict: check === "strict",
      verifyCmdRan: Boolean(details.verifyCmdRan),
      verifyCmdOk: details.verifyCmdOk !== false,
      surfpool: ctx.surfpool,
      failedStage: details.failedStage,
    });
    const reportObj = {
      kind: "failed",
      failedStage: details.failedStage,
      failureReason: details.failureReason,
      expectedHashMatched: Boolean(details.expectedHashMatched),
      binaryBytes: details.binaryBytes,
      binarySha256: details.binarySha256,
      testReceipt: details.testReceipt,
      litesvmStrict: check === "strict",
      draftReport: details.draftReport,
      verifyCmdRan: details.verifyCmdRan,
      verifyCmdOk: details.verifyCmdOk,
      onchainVerification: details.onchainVerification,
      programId: details.programId,
      explorer: details.explorer,
      leaseId: details.leaseId,
      expiresAt: details.expiresAt,
      persistent: Boolean(leaseKey),
      ...ctx,
    };
    const published = await publishSummaryAndComment(reportObj, {
      runId: ctx.runId ?? "",
      runAttempt: ctx.runAttempt ?? "",
      prHeadSha: ctx.prHeadSha ?? null,
    });
    setOutputs({
      ...(details.binarySha256 ? { "binary-sha256": details.binarySha256 } : {}),
      "litesvm-status": details.testReceipt?.summary?.status ?? "",
      "verify-status": published.verifyStatus ?? verifyStatus,
      ...(details.onchainVerification ? { "onchain-verified": String(Boolean(details.onchainVerification.verified)) } : {}),
      status: "failed",
    });
  }

  let maxBytes;
  let expectedSha256;
  const checkPrebuilt = command === "prepare" && !buildCmd && !automatic;
  try {
    maxBytes = envOptionalInt("MAX_BYTES");
    expectedSha256 = envStr("EXPECTED_SHA256") || undefined;
    if (command !== "close") assert(["off", "warn", "strict"].includes(check), "litesvm-check must be off, warn or strict");
    if (envRaw("SURFPOOL_TEST") && command !== "close") {
      assert(surfpoolTest, "surfpool-test requires a non-empty test command.");
      assert(!envStr("VERIFY_CMD"), "Choose either verify-cmd or surfpool-test.");
      if (command === "verify") {
        assert(input, "Offline surfpool-test requires so-path.");
        assert(envStr("DRAFT_PROGRAM_ID"), "Set DRAFT_PROGRAM_ID to your program's public address for offline surfpool-test.");
      }
    }
    if (!automatic && (command === "deploy" || command === "prepare")) assert(input, "so-path input is required for custom builds");
    if (automatic) assert(!expectedSha256, "Provide so-path when pinning expected-sha256");
  } catch (err) {
    if (command !== "close") {
      await publishFailure({ failedStage: "prepare", failureReason: err instanceof Error ? err.message : String(err) });
    }
    throw err;
  }

  const buildEnv = { ...process.env };
  for (const secretKey of [
    "GH_TOKEN",
    "GITHUB_TOKEN",
    "LEASE_KEY",
    "LEASE_FILE",
    "LEASE_ENC_FILE",
    "ACTIONS_ID_TOKEN_REQUEST_URL",
    "ACTIONS_ID_TOKEN_REQUEST_TOKEN",
  ]) {
    delete buildEnv[secretKey];
  }
  let paddingBytes = 0;
  function readBinary() {
    const file = resolve(workDir, input);
    assert(existsSync(file), `Compiled .so binary not found at ${file}`);
    const raw = readFileSync(file);
    const upload = padBinary(raw, { maxBytes, padToMaxBytes: envBool("PAD_TO_MAX_BYTES") });
    paddingBytes = upload.length - raw.length;
    return upload;
  }

  if (command === "prepare") {
    try {
      assert(leaseFile, "LEASE_FILE is required");
      // A source build may require the reserved ID. Prebuilt files can be checked first.
      if (checkPrebuilt) {
        let prebuilt;
        try {
          prebuilt = readBinary();
          checkBinaryHash(prebuilt, expectedSha256);
          // A reusable PR lease needs room for future builds.
          if (!leaseKey) maxBytes ??= prebuilt.length;
        } catch (err) {
          await publishFailure({
            failedStage: "binary",
            failureReason: err instanceof Error ? err.message : String(err),
            binaryBytes: prebuilt?.length,
          });
          throw err;
        }
      }
      const existing = readExistingLease(leaseFile, encFile, leaseKey);
      const { lease, created } = await prepareLease({
        measureCap: automatic ? () => automaticCap(workDir, buildEnv) : undefined,
        apiUrl, existingLease: existing, maxBytes, githubAction: process.env.GITHUB_ACTIONS === "true", prNumber: resolvePrNumber(),
      });
      maskSecret(lease.lease_secret);
      writeFileSync(leaseFile, JSON.stringify(lease), { mode: 0o600 });
      if (created && leaseKey && encFile) {
        writeFileSync(encFile, encryptLease(lease, leaseKey), { mode: 0o600 });
      }
      setOutputs({
        "lease-id": lease.id,
        "program-id": lease.program_id,
        "expires-at": lease.expires_at,
        created: String(created),
      });
      console.log(created ? `Reserved new draft lease ${lease.id} (${lease.program_id})` : `Reusing draft lease ${lease.id} (${lease.program_id})`);
      return;
    } catch (err) {
      if (!commentPublished) {
        await publishFailure({ failedStage: "prepare", failureReason: err instanceof Error ? err.message : String(err) });
      }
      throw err;
    }
  }

  if (command === "close") {
    const lease = readExistingLease(leaseFile, encFile, leaseKey);
    if (!lease) {
      console.log("No saved preview lease to close. No rent reclaimed by this run. Any outstanding one-off previews expire automatically.");
      setOutputs({ status: "none" });
      return;
    }
    const res = await closeLease({ apiUrl, lease });
    const reportObj = {
      kind: "closed",
      leaseId: lease.id,
      programId: lease.program_id,
      recoveredSol: res.recoveredSol,
      ...ctx,
    };
    await publishSummaryAndComment(reportObj, {
      runId: ctx.runId ?? "",
      runAttempt: ctx.runAttempt ?? "",
      prHeadSha: null,
    });
    setOutputs({
      "lease-id": lease.id,
      "program-id": lease.program_id,
      status: res.status,
      "recovered-sol": res.recoveredSol ?? "",
    });
    return;
  }

  // deploy or offline verify
  const isVerifyOnly = command === "verify";
  let lease = null;
  let binary = null;
  let binarySha256 = null;
  let testReceipt = null;
  let verifyCmdRan = false;
  let verifyCmdOk = true;
  let draftReport = null;

  try {
    if (!isVerifyOnly) {
      assert(leaseFile, "LEASE_FILE is required");
      lease = readExistingLease(leaseFile, encFile, leaseKey);
      assert(lease, "Run prepare before deploy");
    }

    if (lease) buildEnv.DRAFT_PROGRAM_ID = lease.program_id;

    if (automatic) {
      try {
        input = buildProgram(workDir, buildEnv);
      } catch (err) {
        await publishFailure({ failedStage: "build", failureReason: err instanceof Error ? err.message : String(err) });
        throw err;
      }
    } else if (buildCmd) {
      console.log(lease ? `Building program for DRAFT_PROGRAM_ID=${lease.program_id}...` : "Building program...");
      const child = spawnSync("bash", ["-euo", "pipefail", "-c", buildCmd], {
        cwd: workDir,
        stdio: "inherit",
        env: buildEnv,
      });
      if (child.status !== 0) {
        const reason = `build-cmd exited with status ${child.status ?? "unknown"}`;
        await publishFailure({ failedStage: "build", failureReason: reason });
        throw new Error(reason);
      }
    }

    const idlPath = envStr("IDL_PATH");
    if (input) {
      try {
        binary = readBinary();
        binarySha256 = checkBinaryHash(binary, expectedSha256);
      } catch (err) {
        await publishFailure({
          failedStage: "binary",
          failureReason: err instanceof Error ? err.message : String(err),
          binaryBytes: binary?.length,
          binarySha256: binary ? checkBinaryHash(binary) : null,
        });
        throw err;
      }
    }

    if (check !== "off") {
      const receiptTmpDir = mkdtempSync(join(tmpdir(), "draft-receipt-"));
      try {
        const receiptOut = envStr("LITESVM_RECEIPT_PATH")
          ? resolve(workDir, envStr("LITESVM_RECEIPT_PATH"))
          : join(receiptTmpDir, "receipt.json");
        const args = [
          fileURLToPath(new URL("./litesvm.mjs", import.meta.url)),
          "--receipt",
          receiptOut,
        ];
        if (input) args.push("--so", resolve(workDir, input));
        if (idlPath) args.push("--idl", resolve(workDir, idlPath));
        const basePath = envStr("LITESVM_BASE_RECEIPT");
        if (basePath) args.push("--base", resolve(workDir, basePath));
        if (check === "strict") args.push("--strict");
        const child = spawnSync(process.execPath, args, { cwd: workDir, stdio: "inherit", env: buildEnv });
        if (existsSync(receiptOut)) {
          testReceipt = JSON.parse(readFileSync(receiptOut, "utf8"));
        }
        if (child.status === 2) {
          const reason = "LiteSVM check found confirmed test-integrity issues. Upload stopped.";
          await publishFailure({
            failedStage: "litesvm",
            failureReason: reason,
            binaryBytes: binary?.length,
            binarySha256,
            expectedHashMatched: Boolean(expectedSha256),
            testReceipt,
          });
          throw new Error(reason);
        }
        if (child.status !== 0) {
          const reason = "LiteSVM check could not complete. Upload stopped.";
          await publishFailure({
            failedStage: "litesvm",
            failureReason: reason,
            binaryBytes: binary?.length,
            binarySha256,
            expectedHashMatched: Boolean(expectedSha256),
            testReceipt,
          });
          throw new Error(reason);
        }
        if (binary) {
          let currentBin = null;
          try {
            currentBin = readBinary();
          } catch {
            // Missing/corrupted binary after LiteSVM check counts as mutation.
          }
          if (!currentBin || !binary.equals(currentBin)) {
            const reason = "Program changed during the LiteSVM check. Upload stopped.";
            await publishFailure({
              failedStage: "binary",
              failureReason: reason,
              binaryBytes: binary.length,
              binarySha256,
              expectedHashMatched: Boolean(expectedSha256),
              testReceipt,
            });
            throw new Error(reason);
          }
        }
      } finally {
        rmSync(receiptTmpDir, { recursive: true, force: true });
      }
    }

    let verifyExit = 0;
    if (verifyCmd) {
      const verifyEnv = { ...buildEnv };
      if (input) verifyEnv.DRAFT_SO_PATH = resolve(workDir, input);
      if (binarySha256) verifyEnv.DRAFT_SO_SHA256 = binarySha256;
      if (binary) verifyEnv.DRAFT_SO_BYTES = String(binary.length);
      if (reportPath) verifyEnv.DRAFT_REPORT_PATH = resolve(workDir, reportPath);
      async function runCheck(url, trace) {
        if (url) {
          trace.scope = ctx.commentScope;
          ctx.surfpool = trace;
          verifyEnv.DRAFT_RPC_URL = verifyEnv.ANCHOR_PROVIDER_URL = verifyEnv.SOLANA_RPC_URL = url;
        }
        console.log("Running " + checkName + "...");
        verifyCmdRan = true;
        const child = spawn("bash", ["-euo", "pipefail", "-c", verifyCmd], {
          cwd: workDir, stdio: "inherit", env: verifyEnv,
        });
        const [code] = await once(child, "close").catch(() => [1]);
        if (trace) trace.commandOk = code === 0;
        return code ?? 1;
      }
      if (surfpoolTest) {
        try {
          verifyExit = await withSurfpool({
            bin: envStr("DRAFT_SURFPOOL_BIN"), workDir, programId: verifyEnv.DRAFT_PROGRAM_ID, binary,
          }, runCheck);
        } catch (err) {
          await publishFailure({
            failedStage: verifyCmdRan ? "binary" : "prepare", failureReason: err.message, binaryBytes: binary?.length, binarySha256,
            testReceipt, verifyCmdRan, verifyCmdOk: ctx.surfpool?.commandOk ?? false,
          });
          throw err;
        }
      } else {
        verifyExit = await runCheck();
      }
      verifyCmdOk = verifyExit === 0;
      if (binary) {
        let currentBin = null;
        try {
          currentBin = readBinary();
        } catch {
          // Missing/corrupted binary after verify-cmd counts as mutation.
        }
        if (!currentBin || !binary.equals(currentBin)) {
          const reason = `Program changed during ${checkName}. Upload stopped.`;
          await publishFailure({
            failedStage: "binary",
            failureReason: reason,
            binaryBytes: binary.length,
            binarySha256,
            expectedHashMatched: Boolean(expectedSha256),
            testReceipt,
            verifyCmdRan,
            verifyCmdOk,
          });
          throw new Error(reason);
        }
      }
    }

    const rollbackPath = envStr("ROLLBACK_RECEIPT");
    if (rollbackPath) {
      try {
        ctx.rollbackReceipt = readWorkspaceJson(workDir, rollbackPath, { maxBytes: MAX_REPORT_BYTES, label: "rollback-receipt" }) ?? {};
      } catch {
        // An unreadable optional receipt must never change the independent preview verdict.
        ctx.rollbackReceipt = {};
      }
    }

    if (reportPath) {
      const resolvedReport = resolve(workDir, reportPath);
      if (existsSync(resolvedReport)) {
        try {
          draftReport = readReport(workDir, reportPath);
        } catch (err) {
          const reason = err instanceof Error ? err.message : String(err);
          await publishFailure({
            failedStage: verifyCmdRan && !verifyCmdOk ? "verify" : "report",
            failureReason: reason,
            binaryBytes: binary?.length,
            binarySha256,
            expectedHashMatched: Boolean(expectedSha256),
            testReceipt,
            verifyCmdRan,
            verifyCmdOk,
          });
          throw err;
        }
      } else if (!verifyCmdRan || verifyCmdOk) {
        const reason = `report-path file not found at ${reportPath}`;
        await publishFailure({
          failedStage: "report",
          failureReason: reason,
          binaryBytes: binary?.length,
          binarySha256,
          expectedHashMatched: Boolean(expectedSha256),
          testReceipt,
          verifyCmdRan,
          verifyCmdOk,
        });
        throw new Error(reason);
      }
    }

    if (checkEventLayout) {
      ctx.eventLayout = checkEvents(workDir, envStr("EVENT_SOURCE"), envStr("READER_IDL"));
      setOutputs({ "event-layout": JSON.stringify(ctx.eventLayout) });
    }
    const reconciled = reconcileVerification({
      eventLayout: ctx.eventLayout,
      draftReport,
      surfpool: ctx.surfpool,
      binarySha256,
      testReceipt,
      litesvmStrict: check === "strict",
      verifyCmdRan,
      verifyCmdOk,
    });
    const { drEval, verifyStatus, blocking } = reconciled;
    if ((verifyCmdRan && !verifyCmdOk) || blocking) {
      const hasErrorFinding = Boolean(draftReport?.findings?.some((f) => f.severity === "error"));
      const eventBlocked = ctx.eventLayout && ctx.eventLayout.status !== "matched" && !drEval?.blocking && verifyCmdOk;
      const reason = eventBlocked ? describeEvents(ctx.eventLayout) : drEval?.overBudget
        ? "Compute budget exceeded in verification report. Upload stopped."
        : draftReport?.previous_finding?.status === "still_failing"
          ? `Previous finding ${draftReport.previous_finding.case || "report"} is still failing. Upload stopped.`
          : hasErrorFinding
            ? "Verification report contains a blocking error finding. Upload stopped."
            : verifyCmdRan && !verifyCmdOk
              ? `${checkName} exited with status ${verifyExit}. Upload stopped.`
              : `Verification report status is ${drEval?.effectiveStatus ?? verifyStatus}. Upload stopped.`;
      await publishFailure({
        failedStage: eventBlocked ? "events" : !drEval?.blocking && verifyCmdOk && testReceipt ? "litesvm" : "verify",
        failureReason: reason,
        binaryBytes: binary?.length,
        binarySha256,
        expectedHashMatched: Boolean(expectedSha256),
        testReceipt,
        draftReport,
        verifyCmdRan,
        verifyCmdOk,
      });
      throw new Error(reason);
    }

    if (isVerifyOnly) {
      const reportObj = {
        kind: "verify",
        expectedHashMatched: Boolean(expectedSha256),
        binaryBytes: binary?.length,
        binarySha256,
        testReceipt,
        litesvmStrict: check === "strict",
        draftReport,
        verifyCmdRan,
        verifyCmdOk,
        ...ctx,
      };
      commentPublished = true;
      const published = await publishSummaryAndComment(reportObj, {
        runId: ctx.runId ?? "",
        runAttempt: ctx.runAttempt ?? "",
        prHeadSha: ctx.prHeadSha ?? null,
      });
      const finalVerifyStatus = published.verifyStatus ?? verifyStatus;
      setOutputs({
        ...(binarySha256 ? { "binary-sha256": binarySha256 } : {}),
        "litesvm-status": testReceipt?.summary?.status ?? "",
        "verify-status": finalVerifyStatus,
        status: verifyActionStatusFor(finalVerifyStatus),
      });
      return;
    }

    let idl = null;
    if (idlPath) {
      try {
        idl = readIdl(workDir, idlPath);
      } catch (err) {
        await publishFailure({
          failedStage: "idl",
          failureReason: err instanceof Error ? err.message : String(err),
          binaryBytes: binary?.length,
          binarySha256,
          expectedHashMatched: Boolean(expectedSha256),
          testReceipt,
          draftReport,
          verifyCmdRan,
          verifyCmdOk,
        });
        throw err;
      }
    }
    const parsedExamples = parseExamples(examplesRaw, idl);
    for (const w of parsedExamples.warnings) console.log(`::warning::${w}`);

    let uploaded;
    try {
      uploaded = await uploadAndWait({ apiUrl, lease, binary, expectedSha256, githubAction: process.env.GITHUB_ACTIONS === "true", prNumber: resolvePrNumber() });
    } catch (err) {
      await publishFailure({
        failedStage: "deploy",
        failureReason: err instanceof Error ? err.message : String(err),
        binaryBytes: binary.length,
        binarySha256,
        expectedHashMatched: Boolean(expectedSha256),
        testReceipt,
        draftReport,
        verifyCmdRan,
        verifyCmdOk,
        programId: lease.program_id,
        explorer: `https://explorer.solana.com/address/${lease.program_id}?cluster=devnet`,
        leaseId: lease.id,
        expiresAt: lease.expires_at,
      });
      throw err;
    }
    console.log(`Upload integrity: ${uploaded.uploadVerification}`);
    let terms = leaseTerms(uploaded.status, lease.expires_at);

    const onchainVerification = await verifyProgram({
      apiUrl,
      lease,
      expectedSha256: uploaded.binarySha256,
    });
    if (onchainVerification.status === "mismatch") {
      const reason = "On-chain ProgramData SHA-256 does not match the uploaded binary. Inspect lease before retrying.";
      await publishFailure({
        failedStage: "onchain_verify",
        failureReason: reason,
        binaryBytes: uploaded.binaryBytes,
        binarySha256: uploaded.binarySha256,
        expectedHashMatched: Boolean(expectedSha256),
        testReceipt,
        draftReport,
        verifyCmdRan,
        verifyCmdOk,
        onchainVerification,
        programId: lease.program_id,
        explorer: uploaded.status.explorer ?? `https://explorer.solana.com/address/${lease.program_id}?cluster=devnet`,
        leaseId: lease.id,
        expiresAt: terms.expiresAt,
      });
      throw new Error(reason);
    }
    console.log(
      onchainVerification.verified
        ? `On-chain verified: ${onchainVerification.commitment ?? "devnet"} (slot ${onchainVerification.last_deployed_slot ?? "?"})`
        : `On-chain verification status: ${onchainVerification.status}`,
    );

    let idlError;
    if (idl) {
      try {
        // An interface can change even when the program bytes are unchanged.
        await uploadIdlFile({ apiUrl, lease, idl });
      } catch (err) {
        // Report the live binary on the PR before failing the step.
        idlError = err;
      }
    }
    let receiptUrl = "";
    let receiptError;
    if (testReceipt) {
      try {
        const prNumber = resolvePrNumber();
        const payload = {
          ...testReceipt,
          ...(ctx.commitSha ? { commit_sha: ctx.commitSha } : {}),
          ...(ctx.repo ? { repo: ctx.repo } : {}),
          ...(prNumber ? { pr_number: prNumber } : {}),
        };
        const res = await uploadReceiptFile({ apiUrl, lease, receipt: payload });
        receiptUrl = res.receipt_url ?? `${apiUrl.replace(/\/+$/, "")}/draft/v1/programs/${lease.id}/receipt`;
      } catch (err) {
        receiptError = err;
        console.log(`::warning::Test receipt upload failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    const now = Date.now();
    if (envBool("AUTO_RENEW") && leaseKey && resolvePrNumber() && !idlError && terms.nextExtensionAt
        && Date.parse(terms.nextExtensionAt) <= now && now < Date.parse(terms.expiresAt)) {
      try {
        terms = leaseTerms(await extendLease({ apiUrl, lease }));
        console.log("Draft renewed the preview through " + terms.expiresAt);
      } catch (err) {
        console.log("::warning::Preview deployed. Check lease status before retrying renewal. " + err.message);
      }
    }
    const explorer = uploaded.status.explorer ?? `https://explorer.solana.com/address/${lease.program_id}?cluster=devnet`;
    const deployTxUrl = uploaded.status.last_deploy_explorer ?? "";
    const deployKind = uploaded.status.last_deploy_kind ?? "deploy";
    const previewUrl = uploaded.status.preview_url ?? `${apiUrl.replace(/\/+$/, "")}/draft/p/${lease.program_id}`;
    const canSimulate = !idlError && Array.isArray(idl?.instructions) && idl.instructions.length > 0;
    const rawIdlIxs = Array.isArray(idl?.instructions)
      ? idl.instructions
      : Array.isArray(idl?.program?.instructions)
        ? idl.program.instructions
        : [];
    const idlInstructions = !idlError
      ? rawIdlIxs.map((ix) => (typeof ix?.name === "string" ? ix.name.trim() : "")).filter(Boolean)
      : [];

    const reportObj = {
      kind: "deployed",
      changed: uploaded.changed,
      deployKind,
      programId: lease.program_id,
      explorer,
      previewUrl,
      expectedHashMatched: Boolean(expectedSha256),
      uploadVerification: uploaded.uploadVerification,
      onchainVerification,
      canSimulate,
      examples: canSimulate ? parsedExamples.examples : [],
      idlFailed: Boolean(idlError),
      idlInstructions,
      receiptUploaded: Boolean(receiptUrl),
      receiptFailed: Boolean(receiptError),
      rentFrontedSol: uploaded.status.rent_fronted_sol ?? null,
      maxBytes: uploaded.status.max_bytes,
      paddingBytes,
      programInfo: uploaded.status.program_info ?? null,
      deployTxUrl,
      binaryBytes: uploaded.binaryBytes,
      binarySha256: uploaded.binarySha256,
      testReceipt,
      litesvmStrict: check === "strict",
      draftReport,
      verifyCmdRan,
      verifyCmdOk,
      leaseId: lease.id,
      ...terms,
      persistent: Boolean(leaseKey),
      ...ctx,
    };

    commentPublished = true;
    const published = await publishSummaryAndComment(reportObj, {
      runId: ctx.runId ?? "",
      runAttempt: ctx.runAttempt ?? "",
      prHeadSha: ctx.prHeadSha ?? null,
    });
    setOutputs({
      ...leaseOutputs(lease, terms),
      "explorer-url": explorer,
      "preview-url": previewUrl,
      "receipt-url": receiptUrl,
      "deploy-tx-url": deployTxUrl,
      "deploy-kind": uploaded.changed ? deployKind : "unchanged",
      "binary-sha256": uploaded.binarySha256,
      "binary-bytes": uploaded.binaryBytes,
      "padding-bytes": paddingBytes,
      "lease-max-bytes": uploaded.status.max_bytes,
      "onchain-bytes": onchainVerification.verified ? onchainVerification.onchain_bytes : undefined,
      "rent-fronted-sol": uploaded.status.rent_fronted_sol,
      "upload-verification": uploaded.uploadVerification,
      "onchain-verified": String(Boolean(onchainVerification.verified)),
      "litesvm-status": testReceipt?.summary?.status ?? "",
      "verify-status": published.verifyStatus ?? verifyStatus,
      status: uploaded.status.status,
    });
    if (idlError) throw idlError;
  } catch (err) {
    // Safety net: no unexpected failure in deploy/verify may leave an earlier green PR comment stale.
    if (!commentPublished) {
      await publishFailure({
        failedStage: lease ? "verify" : "prepare",
        failureReason: err instanceof Error ? err.message : String(err),
        binaryBytes: binary?.length,
        binarySha256,
        testReceipt,
        draftReport,
        verifyCmdRan,
        verifyCmdOk,
      });
    }
    throw err;
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
