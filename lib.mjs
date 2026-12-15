import assert from "node:assert/strict";
import { createCipheriv, createDecipheriv, createHash, randomBytes, scryptSync } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";

export const COMMENT_MARKER = "<!-- 0tx-draft-preview -->";
const BASE58_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const LEASE_ID_RE = /^drf_[0-9a-f]{16}$/;
const LEASE_SECRET_RE = /^drfs_[0-9a-f]{48}$/;

export class HttpError extends Error {
  constructor(status, code, method, message = "") {
    super(message ? `${method} returned HTTP ${status} (${code}): ${message}` : `${method} returned HTTP ${status} (${code})`);
    this.status = status;
    this.code = code;
    this.method = method;
  }
}

export function validateLease(lease) {
  assert(lease && typeof lease === "object", "Lease must be an object");
  assert(typeof lease.id === "string" && LEASE_ID_RE.test(lease.id), "Invalid lease ID");
  assert(typeof lease.lease_secret === "string" && LEASE_SECRET_RE.test(lease.lease_secret), "Invalid lease credential");
  assert(typeof lease.program_id === "string" && BASE58_RE.test(lease.program_id), "Invalid Solana program_id");
  assert(typeof lease.expires_at === "string" && Number.isFinite(Date.parse(lease.expires_at)), "Invalid lease expiry");
  return {
    id: lease.id,
    program_id: lease.program_id,
    lease_secret: lease.lease_secret,
    expires_at: lease.expires_at,
  };
}

/** Authenticated AES-256-GCM encryption for storing lease state in a GitHub Actions artifact. */
export function encryptLease(lease, passphrase) {
  assert(typeof passphrase === "string" && passphrase.length >= 16, "lease-key must be at least 16 characters");
  const valid = validateLease(lease);
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = scryptSync(passphrase, salt, 32);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ct = Buffer.concat([cipher.update(JSON.stringify(valid), "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return JSON.stringify({
    v: 1,
    alg: "aes-256-gcm",
    salt: salt.toString("base64"),
    iv: iv.toString("base64"),
    tag: tag.toString("base64"),
    ct: ct.toString("base64"),
  });
}

export function decryptLease(raw, passphrase) {
  assert(typeof passphrase === "string" && passphrase.length >= 16, "lease-key must be at least 16 characters");
  const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
  assert(parsed && parsed.v === 1 && parsed.alg === "aes-256-gcm", "Unsupported encrypted lease format");
  const salt = Buffer.from(parsed.salt, "base64");
  const iv = Buffer.from(parsed.iv, "base64");
  const tag = Buffer.from(parsed.tag, "base64");
  const ct = Buffer.from(parsed.ct, "base64");
  const key = scryptSync(passphrase, salt, 32);
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  const plain = Buffer.concat([decipher.update(ct), decipher.final()]).toString("utf8");
  return validateLease(JSON.parse(plain));
}

async function fetchJsonWithHeaders(url, init, fetchImpl = fetch) {
  const res = await fetchImpl(url, { ...init, redirect: "error", signal: AbortSignal.timeout(120_000) });
  const body = await res.json().catch(() => null);
  if (!res.ok) {
    const err = new HttpError(res.status, body?.error ?? "unknown_error", init?.method ?? "GET", body?.message ?? "");
    err.body = body;
    throw err;
  }
  assert(body && typeof body === "object", "Expected a JSON response");
  return { body, headers: res.headers };
}

async function fetchJson(url, init, fetchImpl = fetch) {
  return (await fetchJsonWithHeaders(url, init, fetchImpl)).body;
}

/** Request header carrying the SHA-256 (hex) of the upload body. See docs/X-Expected-Sha256.md. */
export const EXPECTED_SHA256_HEADER = "x-expected-sha256";
/** Response header a server sets when it checked the body against EXPECTED_SHA256_HEADER. */
export const VERIFIED_SHA256_HEADER = "x-verified-sha256";

async function poll(label, check, { timeoutMs = 240_000, intervalMs = 3_000, sleepImpl = sleep } = {}) {
  const deadline = Date.now() + timeoutMs;
  do {
    const result = await check();
    if (result !== undefined) return result;
    await sleepImpl(intervalMs);
  } while (Date.now() < deadline);
  throw new Error(`Timed out waiting for ${label}`);
}

const programsBase = (apiUrl) => `${apiUrl.replace(/\/+$/, "")}/draft/v1/programs`;
const authHeader = (lease) => ({ authorization: `Bearer ${lease.lease_secret}` });

export async function prepareLease({ apiUrl = "https://0tx.io", existingLease, maxBytes, fetchImpl = fetch } = {}) {
  const base = programsBase(apiUrl);
  if (existingLease && Date.parse(existingLease.expires_at) > Date.now()) {
    try {
      const current = await fetchJson(`${base}/${existingLease.id}`, { method: "GET" }, fetchImpl);
      if (!["closing", "closed"].includes(current.status)) {
        return { lease: validateLease(existingLease), created: false };
      }
    } catch (err) {
      if (!(err instanceof HttpError && err.status === 404)) throw err;
    }
  }
  const body = maxBytes ? { max_bytes: maxBytes } : {};
  const next = validateLease(
    await fetchJson(
      base,
      { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) },
      fetchImpl,
    ),
  );
  return { lease: next, created: true };
}

export function padBinary(compiled, { maxBytes, padToMaxBytes = false } = {}) {
  assert(Buffer.isBuffer(compiled) && compiled.length > 0, "Compiled .so binary is empty");
  if (maxBytes !== undefined) {
    assert(compiled.length <= maxBytes, `Compiled binary (${compiled.length} bytes) exceeds max-bytes (${maxBytes})`);
  }
  if (padToMaxBytes && maxBytes !== undefined && compiled.length < maxBytes) {
    const padded = Buffer.alloc(maxBytes);
    compiled.copy(padded);
    return padded;
  }
  return compiled;
}

export async function uploadAndWait({
  apiUrl = "https://0tx.io",
  lease,
  binary,
  fetchImpl = fetch,
  sleepImpl = sleep,
  timeoutMs = 240_000,
  intervalMs = 3_000,
}) {
  const valid = validateLease(lease);
  const url = `${programsBase(apiUrl)}/${valid.id}`;
  const hash = createHash("sha256").update(binary).digest("hex");

  let current = await poll(
    "previous upload",
    async () => {
      const status = await fetchJson(url, { method: "GET" }, fetchImpl);
      return status.status === "deploying" ? undefined : status;
    },
    { timeoutMs, intervalMs, sleepImpl },
  );

  if (current.status === "deployed" && current.binary_sha256 === hash) {
    return { status: current, changed: false, binarySha256: hash, binaryBytes: binary.length, hashVerification: "status" };
  }

  let put;
  try {
    put = await fetchJsonWithHeaders(
      url,
      {
        method: "PUT",
        headers: {
          ...authHeader(valid),
          "content-type": "application/octet-stream",
          [EXPECTED_SHA256_HEADER]: hash,
        },
        body: new Uint8Array(binary),
      },
      fetchImpl,
    );
  } catch (err) {
    if (err instanceof HttpError && err.code === "sha256_mismatch") {
      const actual = typeof err.body?.actual === "string" ? err.body.actual : "unknown";
      throw new Error(`Upload rejected before deploy: server hashed the body as ${actual}, local .so is ${hash}`);
    }
    throw err;
  }

  // A server that does not know the header ignores it, so only an echo counts
  // as upload-time verification. Without one, the status check below is the
  // only check, and the result says so.
  const echoed = put.headers?.get?.(VERIFIED_SHA256_HEADER)?.trim().toLowerCase() ?? "";
  if (echoed && echoed !== hash) {
    throw new Error(`Server verified ${echoed} but the local .so is ${hash}; not waiting for this deploy`);
  }
  const hashVerification = echoed ? "upload+status" : "status";

  current = await poll(
    "draft deploy",
    async () => {
      const status = await fetchJson(url, { method: "GET" }, fetchImpl);
      if (status.status === "deploying") return undefined;
      if (status.status === "deployed" && status.binary_sha256 === hash) return status;
      throw new Error(`Draft upload ended as ${status.status}: ${status.error ?? "unexpected binary"}`);
    },
    { timeoutMs, intervalMs, sleepImpl },
  );

  return { status: current, changed: true, binarySha256: hash, binaryBytes: binary.length, hashVerification };
}

export async function closeLease({
  apiUrl = "https://0tx.io",
  lease,
  fetchImpl = fetch,
  sleepImpl = sleep,
  timeoutMs = 240_000,
  intervalMs = 3_000,
}) {
  const valid = validateLease(lease);
  const url = `${programsBase(apiUrl)}/${valid.id}`;
  return poll(
    "draft to accept close",
    async () => {
      try {
        const res = await fetchJson(url, { method: "DELETE", headers: authHeader(valid) }, fetchImpl);
        const rec = res.recovered_sol;
        const recoveredSol =
          typeof rec === "number"
            ? String(rec)
            : typeof rec === "string" && rec.trim() !== ""
              ? rec.trim()
              : null;
        return {
          status: res.status === "closed" ? "closed" : "closing",
          recoveredSol,
        };
      } catch (err) {
        if (err instanceof HttpError && err.code === "deploy_in_progress") return undefined;
        throw err;
      }
    },
    { timeoutMs, intervalMs, sleepImpl },
  );
}

export async function extendLease({ apiUrl = "https://0tx.io", lease, fetchImpl = fetch }) {
  const valid = validateLease(lease);
  return fetchJson(`${programsBase(apiUrl)}/${valid.id}/extend`, { method: "POST", headers: authHeader(valid) }, fetchImpl);
}

export async function uploadIdlFile({ apiUrl = "https://0tx.io", lease, idl, fetchImpl = fetch }) {
  const valid = validateLease(lease);
  assert(idl && typeof idl === "object" && !Array.isArray(idl), "IDL must be a JSON object");
  return fetchJson(
    `${programsBase(apiUrl)}/${valid.id}/idl`,
    { method: "PUT", headers: { ...authHeader(valid), "content-type": "application/json" }, body: JSON.stringify(idl) },
    fetchImpl,
  );
}

export async function fundTesterWallet({ apiUrl = "https://0tx.io", lease, address, fetchImpl = fetch }) {
  const valid = validateLease(lease);
  assert(typeof address === "string" && BASE58_RE.test(address), "Invalid Solana devnet wallet address");
  return fetchJson(
    `${programsBase(apiUrl)}/${valid.id}/fund-tester`,
    {
      method: "POST",
      headers: { ...authHeader(valid), "content-type": "application/json" },
      body: JSON.stringify({ devnet_address: address }),
    },
    fetchImpl,
  );
}

const hashNote = (v) =>
  v === "upload+status"
    ? " · hash checked on upload and after deploy"
    : v === "status"
      ? " · hash checked after deploy"
      : "";

const fmtBytes = (n) => (n >= 1024 ? `${(n / 1024).toFixed(1)} KiB (${n.toLocaleString("en-US")} B)` : `${n} B`);

export function formatComment(report) {
  if (report.kind === "closed") {
    const statusText =
      report.recoveredSol !== null
        ? `Closed · reclaimed **${report.recoveredSol} devnet SOL**`
        : "Close queued for background rent recovery";
    const explorer = report.explorer ?? `https://explorer.solana.com/address/${report.programId}?cluster=devnet`;
    return [
      COMMENT_MARKER,
      "### 0tx draft · Solana Devnet Preview Closed",
      "",
      "| Field | Value |",
      "| --- | --- |",
      `| **Status** | ${statusText} |`,
      `| **Program ID** | [\`${report.programId}\`](${explorer}) |`,
      `| **Lease** | \`${report.leaseId}\` |`,
      "",
      '<sub>Powered by <a href="https://0tx.io/draft">0tx.io/draft</a> · zero-SOL pooled devnet rent.</sub>',
    ].join("\n");
  }

  const statusLabel = !report.changed
    ? "Live (unchanged binary)"
    : report.deployKind === "upgrade"
      ? "Live (in-place upgrade)"
      : "Live (initial deploy)";
  const shortSha = report.commitSha ? `\`${report.commitSha.slice(0, 7)}\`` : "—";
  const txCell = report.deployTxUrl ? `[View on Solana Explorer](${report.deployTxUrl})` : "—";
  const modeCell = report.persistent
    ? "Persistent PR lease (upgrades in place, reclaims rent on close)"
    : "Ephemeral lease (set `lease-key` for sticky in-place upgrades)";
  const extraRows = [];
  if (report.previewUrl) extraRows.push(`| **Preview** | [0tx.io/draft/p/${report.programId.slice(0, 8)}…](${report.previewUrl}) |`);
  if (report.rentFrontedSol) extraRows.push(`| **Rent Fronted** | **${report.rentFrontedSol} devnet SOL** (0 SOL paid by CI) |`);
  const ixs = report.programInfo?.instructions;
  if (Array.isArray(ixs) && ixs.length) {
    const shown = ixs.slice(0, 5).map((n) => `\`${n}\``).join(", ");
    const more = ixs.length > 5 ? ` (+${ixs.length - 5})` : "";
    extraRows.push(`| **Instructions** | ${shown}${more} |`);
  }

  return [
    COMMENT_MARKER,
    "### 0tx draft · Solana Devnet Preview",
    "",
    "| Field | Value |",
    "| --- | --- |",
    `| **Status** | ${statusLabel} |`,
    `| **Program ID** | [\`${report.programId}\`](${report.explorer}) |`,
    ...extraRows,
    `| **Deploy Tx** | ${txCell} |`,
    `| **Commit** | ${shortSha} |`,
    `| **Binary** | ${fmtBytes(report.binaryBytes)} · \`${report.binarySha256.slice(0, 12)}\`${hashNote(report.hashVerification)} |`,
    `| **Lease** | \`${report.leaseId}\` · expires \`${report.expiresAt}\` |`,
    `| **Mode** | ${modeCell} |`,
    "",
    '<sub>Deployed with 0 SOL via <a href="https://0tx.io/draft">0tx.io/draft</a> (pooled devnet rent, auto-reclaimed on PR close or expiry).</sub>',
  ].join("\n");
}

export async function upsertPrComment({
  githubApiUrl = "https://api.github.com",
  repo,
  prNumber,
  token,
  body,
  fetchImpl = fetch,
}) {
  if (!repo || !prNumber || !token) return { ok: false, reason: "missing_context" };
  const base = githubApiUrl.replace(/\/+$/, "");
  const headers = {
    authorization: `Bearer ${token}`,
    accept: "application/vnd.github+json",
    "x-github-api-version": "2022-11-28",
    "content-type": "application/json",
    "user-agent": "0tx-draft-preview-action",
  };

  let existingId = null;
  for (let page = 1; page <= 10; page++) {
    const res = await fetchImpl(`${base}/repos/${repo}/issues/${prNumber}/comments?per_page=100&page=${page}`, { headers });
    if (res.status === 403 || res.status === 404) return { ok: false, reason: "missing_permission", status: res.status };
    if (!res.ok) throw new Error(`GitHub comments list failed (${res.status})`);
    const list = await res.json();
    const match = list.find((c) => typeof c.body === "string" && c.body.includes(COMMENT_MARKER));
    if (match) {
      existingId = match.id;
      break;
    }
    if (list.length < 100) break;
  }

  const target = existingId
    ? `${base}/repos/${repo}/issues/comments/${existingId}`
    : `${base}/repos/${repo}/issues/${prNumber}/comments`;
  const method = existingId ? "PATCH" : "POST";
  const res = await fetchImpl(target, { method, headers, body: JSON.stringify({ body }) });
  if (res.status === 403) return { ok: false, reason: "missing_permission", status: 403 };
  if (!res.ok) throw new Error(`GitHub comment ${method} failed (${res.status})`);
  const saved = await res.json();
  return { ok: true, action: existingId ? "updated" : "created", id: saved.id, url: saved.html_url };
}
