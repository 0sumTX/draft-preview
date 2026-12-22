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

async function fetchJson(url, init, fetchImpl = fetch, onResponse) {
  const res = await fetchImpl(url, { ...init, redirect: "error", signal: AbortSignal.timeout(120_000) });
  const body = await res.json().catch(() => null);
  if (!res.ok) {
    const err = new HttpError(res.status, body?.error ?? "unknown_error", init?.method ?? "GET", body?.message ?? "");
    if (res.status === 428 && body?.error === "pow_required") err.challenge = body;
    throw err;
  }
  assert(body && typeof body === "object", "Expected a JSON response");
  onResponse?.(res);
  return body;
}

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

export function checkBinaryHash(payload, expectedSha256) {
  const hash = createHash("sha256").update(payload).digest("hex");
  if (expectedSha256 !== undefined) {
    assert(typeof expectedSha256 === "string" && /^[a-fA-F0-9]{64}$/.test(expectedSha256), "Invalid expected build SHA-256");
    assert.equal(hash, expectedSha256.toLowerCase(), "Upload bytes do not match expected build SHA-256");
  }
  return hash;
}

export async function uploadAndWait({
  apiUrl = "https://0tx.io",
  lease,
  binary,
  expectedSha256,
  fetchImpl = fetch,
  sleepImpl = sleep,
  timeoutMs = 240_000,
  intervalMs = 3_000,
}) {
  const valid = validateLease(lease);
  const url = `${programsBase(apiUrl)}/${valid.id}`;
  // Snapshot the final payload (including optional padding) before any await.
  const payload = Buffer.from(binary);
  const hash = checkBinaryHash(payload, expectedSha256);

  let current = await poll(
    "previous upload",
    async () => {
      const status = await fetchJson(url, { method: "GET" }, fetchImpl);
      return status.status === "deploying" ? undefined : status;
    },
    { timeoutMs, intervalMs, sleepImpl },
  );

  if (current.status === "deployed" && current.binary_sha256 === hash) {
    return { status: current, changed: false, binarySha256: hash, binaryBytes: payload.length, uploadVerification: "unchanged-status-only" };
  }

  let uploadVerification = "status-only";
  await fetchJson(
    url,
    {
      method: "PUT",
      headers: {
        ...authHeader(valid),
        "content-type": "application/octet-stream",
        "x-expected-sha256": hash,
      },
      body: new Uint8Array(payload),
    },
    fetchImpl,
    (response) => {
      const echo = response.headers.get("x-verified-sha256");
      // Missing echo means an older service may have ignored the header.
      if (echo === null) return;
      assert(response.status === 202 && echo === hash, "Invalid X-Verified-Sha256 upload acknowledgement");
      uploadVerification = "server-verified";
    },
  );

  current = await poll(
    "draft deploy",
    async () => {
      const status = await fetchJson(url, { method: "GET" }, fetchImpl);
      if (status.status === "deploying") return undefined;
      if (status.status === "deployed") {
        const actual = typeof status.binary_sha256 === "string" && /^[a-f0-9]{64}$/i.test(status.binary_sha256)
          ? status.binary_sha256.toLowerCase()
          : "(missing or malformed)";
        assert.equal(actual, hash, "Deployed binary SHA-256 mismatch; inspect lease before retrying");
        return status;
      }
      throw new Error(`Draft upload ended as ${status.status}: ${status.error ?? "unexpected binary"}`);
    },
    { timeoutMs, intervalMs, sleepImpl },
  );

  return { status: current, changed: true, binarySha256: hash, binaryBytes: payload.length, uploadVerification };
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

function hasLeadingZeroBits(buf, bits) {
  let remaining = bits;
  for (const byte of buf) {
    if (remaining <= 0) return true;
    if (remaining >= 8) {
      if (byte !== 0) return false;
      remaining -= 8;
    } else {
      const mask = 0xff << (8 - remaining);
      return (byte & mask) === 0;
    }
  }
  return true;
}

export function solvePow({ pow_challenge: challenge, bits, expires_at: expiresAt }) {
  const start = Date.now();
  const deadline = Math.min(Date.parse(expiresAt), start + 5 * 60_000);
  if (typeof challenge !== "string" || !challenge || !Number.isInteger(bits) || bits < 1 || bits > 28 || !Number.isFinite(deadline)) {
    throw new Error("Invalid proof-of-work challenge");
  }
  for (let nonce = 0; Date.now() < deadline; nonce++) {
    const digest = createHash("sha256").update(`${challenge}:${nonce}`).digest();
    if (hasLeadingZeroBits(digest, bits)) {
      return { nonce: String(nonce), ms: Date.now() - start };
    }
  }
  throw new Error("Proof-of-work challenge expired");
}

export function assertDripReceipt(body, address, amount) {
  assert(!body.error && body.network === "devnet" && body.devnet_address === address && body.sol === amount &&
    typeof body.devnet_tx === "string" && /^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(body.devnet_tx), "Invalid drip receipt");
}

export async function requestDrip({ apiUrl = "https://0tx.io", address, lease = null, amount = null, fetchImpl = fetch }) {
  assert(typeof address === "string" && BASE58_RE.test(address), "Invalid Solana devnet wallet address");
  const base = apiUrl.replace(/\/+$/, "");
  amount ??= (await fetchJson(`${base}/drip/v1/stats`, { method: "GET" }, fetchImpl)).drip_amount_sol;
  assert(Number.isFinite(amount) && amount > 0, "Invalid drip amount");
  const url = lease ? `${programsBase(base)}/${lease.id}/fund-tester` : `${base}/drip/v1/sol`;
  const post = (proof) => fetchJson(url, {
    method: "POST",
    headers: { ...(lease && authHeader(lease)), "content-type": "application/json" },
    body: JSON.stringify({ devnet_address: address, sol: amount, ...proof }),
  }, fetchImpl, (res) => assert.equal(res.status, 200, "Unexpected drip status"));

  const receipt = await post().catch((err) => {
    if (!(err instanceof HttpError && err.challenge)) throw err;
    const { nonce } = solvePow(err.challenge);
    return post({ pow_challenge: err.challenge.pow_challenge, pow_nonce: nonce });
  });
  assertDripReceipt(receipt, address, amount);
  return receipt;
}

export async function fundTesterWallet({ apiUrl, lease, address, fetchImpl }) {
  return requestDrip({ apiUrl, lease: validateLease(lease), address, fetchImpl });
}

const fmtBytes = (n) => (n >= 1024 ? `${(n / 1024).toFixed(1)} KiB (${n.toLocaleString("en-US")} B)` : `${n} B`);
const PREVIEW_FOOTER = '<sub>Deployed via <a href="https://0tx.io/draft">0tx.io/draft</a> · <a href="https://github.com/0sumTX/draft-preview#quick-start-copy-into-githubworkflowsdraft-previewyml">Add previews to your repo</a></sub>';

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
      PREVIEW_FOOTER,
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
  if (report.expectedHashMatched) extraRows.push("| **Build check** | Matched expected SHA-256 |");
  if (report.testReceipt?.summary) {
    const r = report.testReceipt;
    const b = r.binary_check;
    const bits = [];
    if (b?.status === "loaded_and_invoked") {
      bits.push(`Binary loaded & invoked (${b.invoked_tx_count} tx)`);
    } else if (b?.status === "loaded_not_invoked") {
      bits.push("Binary loaded only (0 tx invoked)");
    } else if (b?.status === "not_loaded") {
      bits.push("Deploy binary not loaded in tests");
    }
    if (r.tests) bits.push(`${r.tests.passed} passed`);
    if (r.summary.confirmed_count) bits.push(`${r.summary.confirmed_count} confirmed issue${r.summary.confirmed_count === 1 ? "" : "s"}`);
    else if (r.summary.observation_count) bits.push(`${r.summary.observation_count} observation${r.summary.observation_count === 1 ? "" : "s"}`);
    else bits.push("no issues observed");
    extraRows.push(`| **Tests** | ${bits.join(" · ")} |`);
  }
  if (report.previewUrl) {
    const simulate = report.canSimulate ? ` · [Simulate](${report.previewUrl}#idl)` : "";
    extraRows.push(`| **Preview** | [Open preview](${report.previewUrl})${simulate} |`);
  }
  if (report.idlFailed) extraRows.push("| **Interface** | IDL upload failed. Check the workflow logs. |");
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
    `| **Binary** | ${fmtBytes(report.binaryBytes)} · \`${report.binarySha256.slice(0, 12)}\` |`,
    `| **Lease** | \`${report.leaseId}\` · expires \`${report.expiresAt}\` |`,
    `| **Mode** | ${modeCell} |`,
    "",
    PREVIEW_FOOTER,
  ].join("\n");
}

export async function upsertPrComment({
  githubApiUrl = "https://api.github.com",
  repo,
  prNumber,
  token,
  body,
  marker = COMMENT_MARKER,
  author,
  createIfMissing = true,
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
    const match = list.find((c) => (!author || c.user?.login === author)
      && typeof c.body === "string" && c.body.startsWith(marker));
    if (match) {
      existingId = match.id;
      break;
    }
    if (list.length < 100) break;
  }

  if (!existingId && !createIfMissing) return { ok: true, action: "skipped" };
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
