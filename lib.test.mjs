import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  COMMENT_MARKER,
  closeLease,
  decryptLease,
  encryptLease,
  formatComment,
  fundTesterWallet,
  padBinary,
  prepareLease,
  uploadAndWait,
  upsertPrComment,
  validateLease,
} from "./lib.mjs";

const LEASE = {
  id: "drf_0123456789abcdef",
  program_id: "5XL4J8eCmWABLzxTuqbcRN8iTsurZh7f4uu4sQ3cJnop",
  lease_secret: "drfs_" + "a".repeat(48),
  expires_at: "2035-01-01T00:00:00.000Z",
};

const jsonRes = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const noSleep = async () => {};

test("the native Rust quick starts request the same sBPF v3 tools the Action caches", () => {
  const read = (file) => readFileSync(new URL(file, import.meta.url), "utf8");
  const version = read("action.yml").match(/download\/(v[\d.]+)\/platform-tools-linux-x86_64/)[1];
  for (const file of ["README.md", "SKILL.md"]) {
    const workflow = read(file).split("```yaml")[1].split("```")[0];
    assert.match(workflow, /install-sbf: true/, file);
    assert.ok(workflow.includes(`build-cmd: cargo build-sbf --tools-version ${version} --arch v3`), file);
  }
});

const receipt = { network: "devnet", devnet_address: LEASE.program_id, sol: 0.1, devnet_tx: "2".repeat(88) };
const challenge = { error: "pow_required", pow_challenge: "demo", bits: 7, expires_at: "2035-01-01T00:00:00Z" };

function fundTester(post) {
  return fundTesterWallet({ lease: LEASE, address: receipt.devnet_address, fetchImpl: async (url, init) => {
    if (url === "https://0tx.io/drip/v1/stats") {
      assert.equal(init.headers?.authorization, undefined);
      return jsonRes({ drip_amount_sol: receipt.sol });
    }
    assert.equal(url, `https://0tx.io/draft/v1/programs/${LEASE.id}/fund-tester`);
    assert.equal(init.headers.authorization, `Bearer ${LEASE.lease_secret}`);
    assert.equal(init.redirect, "error");
    const payload = JSON.parse(init.body);
    assert.equal(payload.devnet_address, receipt.devnet_address);
    return post(payload);
  } });
}

test("fund-tester retries a challenge once on the authenticated lease URL and checks the receipt", async () => {
  let calls = 0;
  const result = await fundTester((body) => {
    if (++calls === 1) return jsonRes(challenge, 428);
    assert.equal(body.pow_challenge, challenge.pow_challenge);
    assert.ok(createHash("sha256").update(`demo:${body.pow_nonce}`).digest()[0] <= 1);
    return jsonRes(receipt);
  });
  assert.equal(calls, 2);
  assert.deepEqual(result, receipt);
});

test("fund-tester never reports funding on a missing or mismatched receipt", async () => {
  for (const patch of [{ devnet_tx: undefined }, { devnet_tx: "bad" }, { network: "other" }, { sol: 1 }, { devnet_address: "other" }]) {
    await assert.rejects(fundTester(() => jsonRes({ ...receipt, ...patch })), /invalid drip receipt/i);
  }
});

test("fund-tester stops on pending delivery, a limit, an expired challenge or a second challenge", async () => {
  for (const [status, body, maxCalls, reason] of [
    [502, { error: "delivery_pending" }, 1, /delivery_pending/],
    [429, { error: "rate_limited" }, 1, /rate_limited/],
    [428, { ...challenge, expires_at: "2000-01-01T00:00:00Z" }, 1, /expired/],
    [428, challenge, 2, /pow_required/],
  ]) {
    let calls = 0;
    await assert.rejects(fundTester(() => {
      assert.ok(++calls <= maxCalls);
      return jsonRes(body, status);
    }), reason);
    assert.equal(calls, maxCalls);
  }
});

test("validateLease accepts valid lease and rejects malformed fields", () => {
  assert.deepEqual(validateLease(LEASE), LEASE);
  assert.throws(() => validateLease({ ...LEASE, id: "bad" }));
  assert.throws(() => validateLease({ ...LEASE, lease_secret: "drfs_short" }));
  assert.throws(() => validateLease({ ...LEASE, program_id: "not base58!" }));
  assert.throws(() => validateLease({ ...LEASE, expires_at: "not-a-date" }));
});

test("encryptLease / decryptLease round-trips and rejects wrong key or tampered ciphertext", () => {
  const key = "0123456789abcdef0123456789abcdef";
  const enc = encryptLease(LEASE, key);
  assert.ok(!enc.includes(LEASE.lease_secret), "ciphertext must not contain raw secret");
  assert.deepEqual(decryptLease(enc, key), LEASE);

  assert.throws(() => decryptLease(enc, "wrong-passphrase-1234567890"));

  const tampered = JSON.parse(enc);
  tampered.ct = Buffer.from("tampered").toString("base64");
  assert.throws(() => decryptLease(JSON.stringify(tampered), key));
});

test("prepareLease reuses active non-closed lease without reserving a new one", async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push(`${init.method} ${url}`);
    return jsonRes({ status: "deployed" });
  };
  const out = await prepareLease({ existingLease: LEASE, fetchImpl });
  assert.equal(out.created, false);
  assert.equal(out.lease.id, LEASE.id);
  assert.deepEqual(calls, [`GET https://0tx.io/draft/v1/programs/${LEASE.id}`]);
});

test("prepareLease reserves fresh lease when missing, expired, or closed", async () => {
  const nextLease = { ...LEASE, id: "drf_fedcba9876543210" };
  let postedBody = null;
  const fetchImpl = async (url, init) => {
    if (init.method === "GET") return jsonRes({ status: "closed" });
    postedBody = JSON.parse(init.body);
    return jsonRes(nextLease, 201);
  };
  const out = await prepareLease({ existingLease: LEASE, maxBytes: 32768, fetchImpl });
  assert.equal(out.created, true);
  assert.equal(out.lease.id, nextLease.id);
  assert.deepEqual(postedBody, { max_bytes: 32768 });
});

test("padBinary pads when requested and rejects oversized binaries", () => {
  const small = Buffer.from([1, 2, 3, 4]);
  const unpadded = padBinary(small, { maxBytes: 16, padToMaxBytes: false });
  assert.equal(unpadded.length, 4);

  const padded = padBinary(small, { maxBytes: 16, padToMaxBytes: true });
  assert.equal(padded.length, 16);
  assert.deepEqual(padded.subarray(0, 4), small);
  assert.equal(padded[15], 0);

  assert.throws(() => padBinary(Buffer.alloc(32), { maxBytes: 16 }));
});

test("uploadAndWait skips PUT when binary_sha256 already matches deployed state", async () => {
  const bin = Buffer.from("elf-bytes");
  const hash = createHash("sha256").update(bin).digest("hex");
  const methods = [];
  const fetchImpl = async (_url, init) => {
    methods.push(init.method);
    return jsonRes({ status: "deployed", binary_sha256: hash, explorer: "https://explorer.solana.com/address/x?cluster=devnet" });
  };
  const out = await uploadAndWait({ lease: LEASE, binary: bin, fetchImpl, sleepImpl: noSleep });
  assert.equal(out.changed, false);
  assert.equal(out.uploadVerification, "unchanged-status-only");
  assert.deepEqual(methods, ["GET"]);
});

test("uploadAndWait uploads changed binary and polls until deployed", async () => {
  const bin = Buffer.from("new-elf-bytes");
  const hash = createHash("sha256").update(bin).digest("hex");
  const replies = [
    jsonRes({ status: "ready", binary_sha256: null }),
    jsonRes({ status: "deploying" }, 202),
    jsonRes({ status: "deploying", binary_sha256: hash }),
    jsonRes({
      status: "deployed",
      binary_sha256: hash,
      last_deploy_kind: "upgrade",
      last_deploy_explorer: "https://explorer.solana.com/tx/abc?cluster=devnet",
      explorer: `https://explorer.solana.com/address/${LEASE.program_id}?cluster=devnet`,
    }),
  ];
  const methods = [];
  const fetchImpl = async (_url, init) => {
    methods.push(init.method);
    return replies.shift();
  };
  const out = await uploadAndWait({ lease: LEASE, binary: bin, fetchImpl, sleepImpl: noSleep });
  assert.equal(out.changed, true);
  assert.equal(out.status.last_deploy_kind, "upgrade");
  assert.equal(out.uploadVerification, "status-only");
  assert.deepEqual(methods, ["GET", "PUT", "GET", "GET"]);
});

test("closeLease retries 409 deploy_in_progress and returns recovered SOL (string or number)", async () => {
  const replies = [
    jsonRes({ error: "deploy_in_progress" }, 409),
    jsonRes({ status: "closed", recovered_sol: "0.084823075" }),
  ];
  const fetchImpl = async () => replies.shift();
  const out = await closeLease({ lease: LEASE, fetchImpl, sleepImpl: noSleep });
  assert.deepEqual(out, { status: "closed", recoveredSol: "0.084823075" });
});

test("formatComment includes sticky marker and renders deployed, upgraded, and closed states", () => {
  const deployed = formatComment({
    kind: "deployed",
    changed: true,
    deployKind: "upgrade",
    programId: LEASE.program_id,
    explorer: `https://explorer.solana.com/address/${LEASE.program_id}?cluster=devnet`,
    deployTxUrl: "https://explorer.solana.com/tx/sig?cluster=devnet",
    commitSha: "abcdef1234567890",
    binaryBytes: 32768,
    binarySha256: "99887766554433221100",
    leaseId: LEASE.id,
    expiresAt: LEASE.expires_at,
    persistent: true,
  });
  assert.ok(deployed.startsWith(COMMENT_MARKER));
  assert.match(deployed, /in-place upgrade/);
  assert.match(deployed, /`abcdef1`/);
  assert.match(deployed, /32\.0 KiB/);

  const closed = formatComment({
    kind: "closed",
    leaseId: LEASE.id,
    programId: LEASE.program_id,
    recoveredSol: 0.084823,
  });
  assert.ok(closed.startsWith(COMMENT_MARKER));
  assert.match(closed, /reclaimed \*\*0\.084823 devnet SOL\*\*/);
  for (const comment of [deployed, closed]) {
    assert.match(comment, /github\.com\/0sumTX\/draft-preview#quick-start[^"]*">Add previews to your repo/);
    assert.doesNotMatch(comment, /Simulate/);
  }
});

async function deployFixture(t, { unchanged = false, rejectIdl = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), "draft-preview-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = join(root, "program");
  mkdirSync(project);
  writeFileSync(join(root, "lease.json"), JSON.stringify(LEASE));
  writeFileSync(join(project, "test.so"), "test-binary");
  const hash = createHash("sha256").update("test-binary").digest("hex");
  const requests = [];
  let deployed = unchanged;
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const part of req) body += part;
    const path = req.url.replace(`/draft/v1/programs/${LEASE.id}`, "");
    requests.push(`${req.method} ${path || "/"}`);
    const send = (data, status = 200) => res.writeHead(status).end(JSON.stringify(data));
    if (req.method === "GET") return send(deployed ? { status: "deployed", binary_sha256: hash } : { status: "ready" });
    if (req.headers.authorization !== `Bearer ${LEASE.lease_secret}`) return send({}, 401);
    if (path === "/idl") {
      if (rejectIdl) return send({ error: "invalid_idl" }, 400);
      if (JSON.parse(body).instructions?.[0]?.name !== "check") return send({}, 422);
      return send({ idl_url: "https://example.org/idl" });
    }
    deployed = true;
    return send({ status: "deploying" }, 202);
  }).listen(0, "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");
  const apiUrl = `http://127.0.0.1:${server.address().port}`;
  const script = fileURLToPath(new URL("./index.mjs", import.meta.url));
  const deploy = (idlPath = "") => promisify(execFile)(process.execPath, [script, "deploy"], {
    env: { API_URL: apiUrl, LEASE_FILE: join(root, "lease.json"), WORKING_DIRECTORY: project,
      GITHUB_WORKSPACE: project, SO_PATH: "test.so", IDL_PATH: idlPath, COMMENT: "false" },
    timeout: 5000,
  });
  const file = join(project, "test.json");
  writeFileSync(file, JSON.stringify({ instructions: [{ name: "check" }] }));
  return { requests, deploy, file, apiUrl };
}

test("deploy only publishes an explicitly selected IDL after the binary is live", async (t) => {
  const { requests, deploy, apiUrl } = await deployFixture(t);
  const { stdout } = await deploy("test.json");
  assert.deepEqual(requests, ["GET /", "PUT /", "GET /", "PUT /idl"]);
  assert.ok(stdout.includes(`[Simulate](${apiUrl}/draft/p/${LEASE.program_id}#idl)`));
  assert.ok(!stdout.includes(LEASE.lease_secret));
});

test("deploy omits IDL uploads by default and accepts an IDL-only update", async (t) => {
  const { requests, deploy } = await deployFixture(t, { unchanged: true });
  assert.doesNotMatch((await deploy()).stdout, /Simulate/);
  assert.deepEqual(requests, ["GET /"]);
  assert.match((await deploy("test.json")).stdout, /Simulate/);
  assert.deepEqual(requests, ["GET /", "GET /", "PUT /idl"]);
});

test("an IDL refusal reports the live deployment without a simulation link and fails the step", async (t) => {
  const { deploy } = await deployFixture(t, { rejectIdl: true });
  await assert.rejects(deploy("test.json"), (err) => {
    assert.match(err.stderr, /invalid_idl/);
    assert.match(err.stdout, /IDL upload failed/);
    assert.doesNotMatch(err.stdout, /Simulate/);
    return true;
  });
});

test("invalid or unrelated JSON stops the deploy without printing the contents", async (t) => {
  const { requests, deploy, file } = await deployFixture(t);
  for (const value of ["not-json-sensitive", "[]", '{"other":"sensitive"}']) {
    writeFileSync(file, value);
    await assert.rejects(deploy("test.json"), (err) => /idl-path/.test(err.stderr) && !err.stderr.includes("sensitive"));
  }
  assert.deepEqual(requests, []);
});

test("an IDL symlink outside the workspace is never published", async (t) => {
  const { requests, deploy, file } = await deployFixture(t);
  symlinkSync("../lease.json", join(dirname(file), "outside.json"));
  await assert.rejects(deploy("outside.json"), /workspace/);
  assert.deepEqual(requests, []);
});

test("upsertPrComment creates new comment, updates existing sticky comment, and degrades gracefully on 403", async () => {
  // 1. Creates new comment when marker absent
  let lastReq = null;
  const created = await upsertPrComment({
    repo: "0sumTX/0tx",
    prNumber: 7,
    token: "tok",
    body: `${COMMENT_MARKER}\nhello`,
    fetchImpl: async (url, init) => {
      if (!init.method || init.method === "GET") return jsonRes([{ id: 1, body: "unrelated" }]);
      lastReq = { url, method: init.method, body: JSON.parse(init.body) };
      return jsonRes({ id: 99, html_url: "https://github.com/0sumTX/0tx/pull/7#issuecomment-99" }, 201);
    },
  });
  assert.equal(created.ok, true);
  assert.equal(created.action, "created");
  assert.equal(lastReq.method, "POST");

  // 2. Updates existing comment when marker found
  const updated = await upsertPrComment({
    repo: "0sumTX/0tx",
    prNumber: 7,
    token: "tok",
    body: `${COMMENT_MARKER}\nupdated`,
    fetchImpl: async (url, init) => {
      if (!init.method || init.method === "GET") return jsonRes([{ id: 42, body: `${COMMENT_MARKER}\nold` }]);
      lastReq = { url, method: init.method, body: JSON.parse(init.body) };
      return jsonRes({ id: 42, html_url: "https://github.com/0sumTX/0tx/pull/7#issuecomment-42" });
    },
  });
  assert.equal(updated.ok, true);
  assert.equal(updated.action, "updated");
  assert.equal(lastReq.method, "PATCH");
  assert.match(lastReq.url, /\/issues\/comments\/42$/);

  // 3. Degrades gracefully on 403 missing permission
  const denied = await upsertPrComment({
    repo: "0sumTX/0tx",
    prNumber: 7,
    token: "tok",
    body: `${COMMENT_MARKER}\nhello`,
    fetchImpl: async () => new Response("Forbidden", { status: 403 }),
  });
  assert.equal(denied.ok, false);
  assert.equal(denied.reason, "missing_permission");
});

test("uploadAndWait sends the exact padded payload hash and validates the server echo", async () => {
  const binary = padBinary(Buffer.from("elf"), { maxBytes: 32, padToMaxBytes: true });
  const hash = createHash("sha256").update(binary).digest("hex");
  const original = Buffer.from(binary);
  const methods = [];
  const out = await uploadAndWait({
    lease: LEASE, binary, expectedSha256: hash.toUpperCase(), sleepImpl: noSleep,
    fetchImpl: async (_url, init) => {
      methods.push(init.method);
      if (methods.length === 1) {
        binary.fill(255); // caller mutation must not change the hashed upload
        return jsonRes({ status: "ready" });
      }
      if (init.method === "PUT") {
        assert.equal(new Headers(init.headers).get("x-expected-sha256"), hash);
        assert.deepEqual(Buffer.from(init.body), original);
        return new Response(JSON.stringify({ status: "deploying" }), {
          status: 202, headers: { "X-Verified-Sha256": hash },
        });
      }
      return jsonRes({ status: "deployed", binary_sha256: hash });
    },
  });
  assert.equal(out.uploadVerification, "server-verified");
  assert.equal(out.binarySha256, hash);
  assert.equal(out.binaryBytes, 32);
  assert.deepEqual(methods, ["GET", "PUT", "GET"]);
});

test("uploadAndWait rejects malformed or mismatching build receipts before any network call", async () => {
  for (const expectedSha256 of ["not-a-hash", "0".repeat(64)]) {
    await assert.rejects(uploadAndWait({
      lease: LEASE, binary: Buffer.from("elf"), expectedSha256,
      fetchImpl: async () => assert.fail("unexpected network call"),
    }), /expected build SHA-256/i);
  }
});

test("uploadAndWait rejects invalid verification echoes without retrying", async () => {
  const binary = Buffer.from("elf");
  const hash = createHash("sha256").update(binary).digest("hex");
  for (const [echo, code] of [["0".repeat(64), 202], ["bad", 202], ["", 202], [hash, 200]]) {
    const methods = [];
    await assert.rejects(uploadAndWait({
      lease: LEASE, binary, sleepImpl: noSleep,
      fetchImpl: async (_url, init) => {
        methods.push(init.method);
        if (init.method === "GET") return jsonRes({ status: "ready" });
        return new Response(JSON.stringify({ status: "deploying" }), {
          status: code, headers: { "X-Verified-Sha256": echo },
        });
      },
    }), /Invalid X-Verified-Sha256/);
    assert.deepEqual(methods, ["GET", "PUT"]);
  }
});

test("uploadAndWait preserves HTTP mismatch errors and never retries rejected uploads", async () => {
  for (const code of [400, 422]) {
    const methods = [];
    await assert.rejects(uploadAndWait({
      lease: LEASE, binary: Buffer.from("elf"), sleepImpl: noSleep,
      fetchImpl: async (_url, init) => {
        methods.push(init.method);
        return init.method === "GET"
          ? jsonRes({ status: "ready" })
          : jsonRes({ error: "sha256_mismatch" }, code);
      },
    }), (err) => err.status === code && err.code === "sha256_mismatch");
    assert.deepEqual(methods, ["GET", "PUT"]);
  }
});

test("uploadAndWait requires a matching final status hash even after a valid echo", async () => {
  const binary = Buffer.from("elf");
  const hash = createHash("sha256").update(binary).digest("hex");
  for (const echo of [true, false]) {
    for (const actual of [undefined, "bad", "0".repeat(64)]) {
      const methods = [];
      await assert.rejects(uploadAndWait({
        lease: LEASE, binary, sleepImpl: noSleep,
        fetchImpl: async (_url, init) => {
          methods.push(init.method);
          if (methods.length === 1) return jsonRes({ status: "ready" });
          if (init.method === "PUT") return new Response(JSON.stringify({ status: "deploying" }), {
            status: 202, headers: echo ? { "X-Verified-Sha256": hash } : {},
          });
          return jsonRes({ status: "deployed", binary_sha256: actual });
        },
      }), /Deployed binary SHA-256 mismatch/);
      assert.deepEqual(methods, ["GET", "PUT", "GET"]);
    }
  }
});
