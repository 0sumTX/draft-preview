import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  checkBinaryHash,
  closeLease,
  decryptLease,
  encryptLease,
  formatComment,
  padBinary,
  prepareLease,
  uploadAndWait,
  uploadIdlFile,
  upsertPrComment,
  validateLease,
} from "./lib.mjs";

const [command] = process.argv.slice(2);
assert(["prepare", "deploy", "close"].includes(command), "usage: index.mjs prepare|deploy|close");

const envStr = (k, fallback = "") => (process.env[k] ?? fallback).trim();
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

function readIdl(workDir, input) {
  const file = realpathSync(resolve(workDir, input));
  const workspace = realpathSync(envStr("GITHUB_WORKSPACE") || workDir);
  assert(file.startsWith(workspace + sep), "idl-path must resolve inside the workspace");
  const stat = statSync(file);
  assert(stat.isFile() && stat.size <= 512 * 1024, "idl-path must be a file up to 512 KiB");
  const raw = readFileSync(file, "utf8");
  let idl;
  try {
    idl = JSON.parse(raw);
  } catch {
    // JSON.parse errors may quote a private file selected by mistake.
    throw new Error("idl-path must contain valid JSON");
  }
  assert(Array.isArray(idl?.instructions) || Array.isArray(idl?.program?.instructions),
    "idl-path must point to an Anchor or Codama IDL with an instructions array");
  return idl;
}

function resolvePrNumber() {
  const explicit = envStr("PR_NUMBER");
  if (explicit && /^\d+$/.test(explicit)) return Number(explicit);
  const eventPath = process.env.GITHUB_EVENT_PATH;
  if (eventPath && existsSync(eventPath)) {
    const ev = JSON.parse(readFileSync(eventPath, "utf8"));
    const n = ev?.pull_request?.number ?? ev?.number;
    if (typeof n === "number" && n > 0) return n;
  }
  return null;
}

async function maybeComment(body) {
  if (!envBool("COMMENT", true)) return;
  const prNumber = resolvePrNumber();
  const repo = envStr("GITHUB_REPOSITORY");
  const token = envStr("GH_TOKEN");
  if (!prNumber || !repo || !token) return;
  const result = await upsertPrComment({
    githubApiUrl: envStr("GITHUB_API_URL", "https://api.github.com"),
    repo,
    prNumber,
    token,
    body,
  });
  if (!result.ok) {
    console.log(
      `::warning::Skipped PR comment (${result.reason}). Grant 'pull-requests: write' permission to enable sticky preview comments.`,
    );
  } else {
    console.log(`PR comment ${result.action}: ${result.url}`);
  }
}

async function main() {
  const apiUrl = envStr("API_URL", "https://0tx.io");
  const leaseFile = envStr("LEASE_FILE");
  const encFile = envStr("LEASE_ENC_FILE");
  const leaseKey = envStr("LEASE_KEY");
  const maxBytes = envOptionalInt("MAX_BYTES");
  const expectedSha256 = envStr("EXPECTED_SHA256") || undefined;
  const workDir = resolve(envStr("WORKING_DIRECTORY", "."));
  const buildCmd = envStr("BUILD_CMD");
  const check = envStr("LITESVM_CHECK", "off");
  if (command !== "close") assert(["off", "warn", "strict"].includes(check), "litesvm-check must be off, warn or strict");
  const input = envStr("SO_PATH");
  const checkPrebuilt = command === "prepare" && expectedSha256 && !buildCmd;
  if (command === "deploy" || checkPrebuilt) assert(input, "so-path input is required for deploy");

  function readBinary() {
    const file = resolve(workDir, input);
    assert(existsSync(file), `Compiled .so binary not found at ${file}`);
    return padBinary(readFileSync(file), { maxBytes, padToMaxBytes: envBool("PAD_TO_MAX_BYTES") });
  }

  if (command === "prepare") {
    assert(leaseFile, "LEASE_FILE is required");
    // A source build may require the reserved ID. Prebuilt files can be checked first.
    if (checkPrebuilt) checkBinaryHash(readBinary(), expectedSha256);
    const existing = readExistingLease(leaseFile, encFile, leaseKey);
    const { lease, created } = await prepareLease({ apiUrl, existingLease: existing, maxBytes });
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
  }

  if (command === "close") {
    const lease = readExistingLease(leaseFile, encFile, leaseKey);
    if (!lease) {
      console.log("No saved preview lease to close.");
      setOutputs({ status: "none" });
      return;
    }
    const res = await closeLease({ apiUrl, lease });
    const comment = formatComment({
      kind: "closed",
      leaseId: lease.id,
      programId: lease.program_id,
      recoveredSol: res.recoveredSol,
    });
    appendSummary(comment);
    await maybeComment(comment);
    setOutputs({
      "lease-id": lease.id,
      "program-id": lease.program_id,
      status: res.status,
      "recovered-sol": res.recoveredSol ?? "",
    });
    return;
  }

  // deploy
  assert(leaseFile, "LEASE_FILE is required");
  const lease = readExistingLease(leaseFile, encFile, leaseKey);
  assert(lease, "Run prepare before deploy");

  const buildEnv = { ...process.env, DRAFT_PROGRAM_ID: lease.program_id };
  for (const secretKey of ["GH_TOKEN", "GITHUB_TOKEN", "LEASE_KEY", "LEASE_FILE", "LEASE_ENC_FILE"]) {
    delete buildEnv[secretKey];
  }
  if (buildCmd) {
    console.log(`Building program for DRAFT_PROGRAM_ID=${lease.program_id}...`);
    const child = spawnSync("bash", ["-euo", "pipefail", "-c", buildCmd], {
      cwd: workDir,
      stdio: "inherit",
      env: buildEnv,
    });
    if (child.status !== 0) {
      throw new Error(`build-cmd exited with status ${child.status ?? "unknown"}`);
    }
  }

  const idlPath = envStr("IDL_PATH");
  const binary = readBinary();
  let testReceipt = null;
  if (check !== "off") {
    if (expectedSha256) checkBinaryHash(binary, expectedSha256);
    const receiptTmpDir = mkdtempSync(join(tmpdir(), "draft-receipt-"));
    try {
      const receiptOut = envStr("LITESVM_RECEIPT_PATH")
        ? resolve(workDir, envStr("LITESVM_RECEIPT_PATH"))
        : join(receiptTmpDir, "receipt.json");
      const args = [
        fileURLToPath(new URL("./litesvm.mjs", import.meta.url)),
        "--so",
        resolve(workDir, input),
        "--receipt",
        receiptOut,
      ];
      if (idlPath) args.push("--idl", resolve(workDir, idlPath));
      const basePath = envStr("LITESVM_BASE_RECEIPT");
      if (basePath) args.push("--base", resolve(workDir, basePath));
      if (check === "strict") args.push("--strict");
      const child = spawnSync(process.execPath, args, { cwd: workDir, stdio: "inherit", env: buildEnv });
      if (existsSync(receiptOut)) {
        testReceipt = JSON.parse(readFileSync(receiptOut, "utf8"));
      }
      if (child.status === 2) throw Error("LiteSVM check found confirmed test-integrity issues. Upload stopped.");
      if (child.status !== 0) throw Error("LiteSVM check could not complete. Upload stopped.");
      assert(binary.equals(readBinary()), "Program changed during the LiteSVM check. Upload stopped.");
    } finally {
      rmSync(receiptTmpDir, { recursive: true, force: true });
    }
  }

  const idl = idlPath ? readIdl(workDir, idlPath) : null;
  const uploaded = await uploadAndWait({ apiUrl, lease, binary, expectedSha256 });
  console.log(`Upload integrity: ${uploaded.uploadVerification}`);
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
  const explorer = uploaded.status.explorer ?? `https://explorer.solana.com/address/${lease.program_id}?cluster=devnet`;
  const deployTxUrl = uploaded.status.last_deploy_explorer ?? "";
  const deployKind = uploaded.status.last_deploy_kind ?? "deploy";

  const previewUrl = uploaded.status.preview_url ?? `${apiUrl.replace(/\/+$/, "")}/draft/p/${lease.program_id}`;
  const comment = formatComment({
    kind: "deployed",
    changed: uploaded.changed,
    deployKind,
    programId: lease.program_id,
    explorer,
    previewUrl,
    expectedHashMatched: Boolean(expectedSha256),
    canSimulate: !idlError && Array.isArray(idl?.instructions) && idl.instructions.length > 0,
    idlFailed: Boolean(idlError),
    rentFrontedSol: uploaded.status.rent_fronted_sol ?? null,
    programInfo: uploaded.status.program_info ?? null,
    deployTxUrl,
    commitSha: envStr("GITHUB_SHA"),
    binaryBytes: uploaded.binaryBytes,
    binarySha256: uploaded.binarySha256,
    testReceipt,
    leaseId: lease.id,
    expiresAt: lease.expires_at,
    persistent: Boolean(leaseKey),
  });

  appendSummary(comment);
  await maybeComment(comment);
  setOutputs({
    "lease-id": lease.id,
    "program-id": lease.program_id,
    "explorer-url": explorer,
    "preview-url": previewUrl,
    "deploy-tx-url": deployTxUrl,
    "deploy-kind": uploaded.changed ? deployKind : "unchanged",
    "binary-sha256": uploaded.binarySha256,
    "upload-verification": uploaded.uploadVerification,
    "litesvm-status": testReceipt?.summary?.status ?? "",
    "expires-at": lease.expires_at,
    status: uploaded.status.status,
  });
  if (idlError) throw idlError;
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
