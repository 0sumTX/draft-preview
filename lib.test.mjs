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
  acceptsAnyError,
  auditCargoManifest,
  buildReceipt,
  formatReceiptMarkdown,
  instrumentLiteSvmSource,
  readObservations,
} from "./litesvm.mjs";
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

test("a duplicate matters when the next assertion accepts any error from that call", () => {
  const send = "        let result = svm.send_transaction(tx2);";
  const source = assertion => send + "\n    " + assertion;
  assert.ok(acceptsAnyError(source('assert!(result.is_err(), "reject");'), 1, 26));
  assert.ok(acceptsAnyError("assert!(svm.send_transaction(tx).is_err());", 1, 13));
  assert.ok(!acceptsAnyError(source("assert!(another.is_err());"), 1, 26));
  assert.ok(!acceptsAnyError(source("assert_eq!(result.unwrap_err().err, TransactionError::AlreadyProcessed);"), 1, 26));
  assert.ok(!acceptsAnyError(source("let result = another(); assert!(result.is_err());"), 1, 26));
});

test("only a runtime duplicate with a broad assertion becomes a finding", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "draft-trace-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "cases.rs"), "let res = svm.send_transaction(tx);\nassert!(res.is_err());");
  const duplicate = "duplicate\tchecks::deposit\tcases.rs\t1\t15\n";
  assert.equal(readObservations("observed\n", dir).findings.length, 0);
  const report = readObservations("observed\n" + duplicate + duplicate, dir);
  assert.equal(report.findings.length, 1);
  assert.equal(report.findings[0].line, 1);
  assert.equal(report.duplicates, 2);
  assert.throws(() => readObservations("", dir), /No LiteSVM/);
  assert.throws(() => readObservations("observed\nbad\n", dir), /Invalid/);
});

test("distinguishes loaded, invoked, and uninvoked deploy binaries without false confidence", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "draft-bin-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sha = "a".repeat(64);
  const other = "b".repeat(64);
  const prog = "Prog111111111111111111111111111111111111111";

  const notLoaded = readObservations(
    `observed\nprogram\tt1\t${prog}\t${other}\t1024\ntx\tt1\tok\t1\t\t\t${prog}\tt.rs\t1\t1\n`,
    dir,
    { soSha256: sha, soLabel: "target/deploy/app.so" },
  );
  assert.equal(notLoaded.binary_check.status, "not_loaded");
  assert.equal(notLoaded.all_findings[0].kind, "binary_not_loaded");
  assert.equal(notLoaded.all_findings[0].confidence, "confirmed");

  const loadedOnly = readObservations(
    `observed\nprogram\tt1\t${prog}\t${sha}\t1024\ntx\tt1\tok\t1\t\t\tOther111\tt.rs\t1\t1\n`,
    dir,
    { soSha256: sha, soLabel: "target/deploy/app.so" },
  );
  assert.equal(loadedOnly.binary_check.status, "loaded_not_invoked");
  assert.equal(loadedOnly.programs[0].loaded, true);
  assert.equal(loadedOnly.programs[0].invoked, false);
  assert.equal(loadedOnly.all_findings[0].kind, "binary_not_invoked");
  assert.equal(loadedOnly.all_findings[0].confidence, "confirmed");

  const invoked = readObservations(
    `observed\nprogram\tt1\t${prog}\t${sha}\t1024\ntx\tt1\tok\t1\t\t\t${prog}\tt.rs\t1\t1\ntx\tt2\terr\t1\tInstructionError(0, Custom(1))\t${prog}\t${prog}\tt.rs\t2\t1\n`,
    dir,
    { soSha256: sha, soLabel: "target/deploy/app.so" },
  );
  assert.equal(invoked.binary_check.status, "loaded_and_invoked");
  assert.equal(invoked.binary_check.invoked_tx_count, 2);
  assert.equal(invoked.binary_check.succeeded_tx_count, 1);
  assert.equal(invoked.binary_check.failed_tx_count, 1);
  assert.equal(invoked.all_findings.length, 0);
});

test("treats broad is_err() program errors as observations with decoded error names, never false alarms", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "draft-broad-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(
    join(dir, "error.rs"),
    "pub enum ABLError {\n  InvalidWalletEntry = 4111,\n  AccountAllowed = 4113,\n}\n",
  );
  writeFileSync(
    join(dir, "allow_list_test.rs"),
    [
      "mod freeze {",
      "  async fn wrong_addr_fails() {",
      "    let res = ctx.freeze_permissionless().await;",
      "    assert!(res.is_err());",
      "  }",
      "  async fn typed_check_fails() {",
      "    let res = ctx.freeze_permissionless().await;",
      "    assert_eq!(res.unwrap_err().err, InstructionError(0, Custom(4111)));",
      "  }",
      "}",
    ].join("\n"),
  );
  const prog = "Gate111111111111111111111111111111111111111";
  const events = [
    "observed",
    `tx\tfreeze::wrong_addr_fails\terr\t1\tInstructionError(0, Custom(4113))\t${prog}\t${prog}\thelper.rs\t50\t9`,
    `tx\tfreeze::typed_check_fails\terr\t1\tInstructionError(0, Custom(4111))\t${prog}\t${prog}\thelper.rs\t50\t9`,
  ].join("\n") + "\n";

  const obs = readObservations(events, dir);
  const receipt = buildReceipt(obs, null, { litesvmVersion: "0.11.0" });
  assert.equal(receipt.summary.status, "observations");
  assert.equal(receipt.summary.confirmed_count, 0);
  assert.equal(receipt.summary.blocking_count, 0);
  assert.equal(receipt.summary.observation_count, 1);
  assert.equal(receipt.findings[0].kind, "broad_error_assertion");
  assert.equal(receipt.findings[0].confidence, "observation");
  assert.equal(receipt.findings[0].file, "allow_list_test.rs");
  assert.equal(receipt.findings[0].line, 4);
  assert.match(receipt.findings[0].observed, /ABLError::AccountAllowed/);

  const md = formatReceiptMarkdown(receipt, dir, true);
  assert.match(md, /^### ℹ️ /);
  assert.doesNotMatch(md, /Strict check failed/);
  assert.match(md, /ABLError::AccountAllowed/);
});

test("confirms pre-program rejections behind broad assertions and stays silent on intentional replay checks", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "draft-preprog-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(
    join(dir, "tests.rs"),
    [
      "fn accidental_replay() {",
      "  let res = svm.send_transaction(tx);",
      "  assert!(res.is_err());",
      "}",
      "fn intentional_replay() {",
      "  let err = ctx.send_expect_error();",
      "  assert!(matches!(err, TransactionError::AlreadyProcessed));",
      "}",
    ].join("\n"),
  );
  const events = [
    "observed",
    "tx\taccidental_replay\terr\t0\tAlreadyProcessed\t\t\ttests.rs\t2\t17",
    "tx\tintentional_replay\terr\t0\tAlreadyProcessed\t\t\thelper.rs\t10\t5",
  ].join("\n") + "\n";
  const receipt = buildReceipt(readObservations(events, dir), null);
  assert.equal(receipt.summary.confirmed_count, 1);
  assert.equal(receipt.summary.blocking_count, 1);
  assert.equal(receipt.findings[0].test, "accidental_replay");
  assert.equal(receipt.findings[0].kind, "pre_program_rejection");
  assert.equal(receipt.findings[0].confidence, "confirmed");
});

test("confirms CPI signer leaks in downgrade tests while treating normal CPI signers as observations", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "draft-cpi-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const hook = "Hook111111111111111111111111111111111111111";
  const sys = "11111111111111111111111111111111";
  const sha = "c".repeat(64);
  const events = [
    "observed",
    `program\tt\t${hook}\t${sha}\t2048`,
    `tx\ttest_deposit_with_hook_extra_signer_is_downgraded\tok\t1\t\t\t${hook}\tt.rs\t1\t1`,
    // Builtin System Program CPI with signer must never trigger any finding.
    `cpi\ttest_normal_flow\t${hook}\t${sys}\t2\t1\t2`,
    // Self-CPI (e.g., Anchor/Pinocchio event-authority emission) must never trigger a finding.
    `cpi\ttest_deposit_with_hook_extra_signer_is_downgraded\t${hook}\t${hook}\t2\t1\t0`,
    // Clean downgrade test with 0 signers produces zero findings.
    `cpi\ttest_clean_signer_is_downgraded\tEscrow111\t${hook}\t2\t0\t0`,
    // Mutated downgrade test forwarding signers produces a confirmed issue.
    `cpi\ttest_deposit_with_hook_extra_signer_is_downgraded\tEscrow111\t${hook}\t2\t2\t4`,
    // Non-downgrade test forwarding signers to a user program is an observation only.
    `cpi\ttest_companion_delegate\tEscrow111\t${hook}\t2\t1\t1`,
  ].join("\n") + "\n";
  const receipt = buildReceipt(readObservations(events, dir), null);
  assert.equal(receipt.summary.confirmed_count, 1);
  assert.equal(receipt.summary.observation_count, 1);
  const leak = receipt.findings.find((f) => f.kind === "cpi_privilege_leak");
  assert.equal(leak.confidence, "confirmed");
  assert.equal(leak.test, "test_deposit_with_hook_extra_signer_is_downgraded");
  const obs = receipt.findings.find((f) => f.kind === "cpi_signer_forwarded");
  assert.equal(obs.confidence, "observation");
  assert.equal(obs.test, "test_companion_delegate");
});

test("reports skipped feature-gated Cargo test targets as observations and stays silent on intentionally filtered runs", () => {
  const metadata = {
    workspace_members: ["pkg-int"],
    packages: [
      {
        id: "pkg-int",
        name: "paykit-integration-tests",
        targets: [
          { name: "tx_v1_litesvm", kind: ["test"], "required-features": [] },
          { name: "settlement_onchain", kind: ["test"], "required-features": ["testkit"] },
          { name: "confidential_integration", kind: ["test"], "required-features": ["confidential", "worker"] },
        ],
      },
    ],
  };
  const cargoOutput = [
    "     Running tests/tx_v1_litesvm.rs (target/debug/deps/tx_v1_litesvm-abcdef123456)",
    "test result: ok. 2 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.10s",
  ].join("\n");

  // Unfiltered workspace/package run flags skipped feature-gated targets as observations.
  const full = auditCargoManifest(metadata, cargoOutput, ["-p", "paykit-integration-tests"]);
  assert.equal(full.declared_test_targets, 3);
  assert.equal(full.executed_test_targets, 1);
  assert.deepEqual(full.skipped_targets.map((t) => t.name), ["settlement_onchain", "confidential_integration"]);
  const receipt = buildReceipt(null, full);
  assert.equal(receipt.summary.confirmed_count, 0);
  assert.equal(receipt.summary.observation_count, 2);

  // Explicitly filtered `--test tx_v1_litesvm` produces zero skipped targets (no false alarm).
  const filtered = auditCargoManifest(metadata, cargoOutput, ["-p", "paykit-integration-tests", "--test", "tx_v1_litesvm"]);
  assert.equal(filtered.declared_test_targets, 1);
  assert.equal(filtered.executed_test_targets, 1);
  assert.equal(filtered.skipped_targets.length, 0);

  // ANSI-colored Cargo output (CARGO_TERM_COLOR=always in GitHub Actions) still matches executed targets.
  const colored = "\x1b[1m\x1b[32m     Running\x1b[0m tests/tx_v1_litesvm.rs (target/debug/deps/tx_v1_litesvm-abcdef123456)\ntest result: \x1b[32mok\x1b[0m. 2 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.10s\n";
  const fromAnsi = auditCargoManifest(metadata, colored, ["-p", "paykit-integration-tests", "--test", "tx_v1_litesvm"]);
  assert.equal(fromAnsi.executed_test_targets, 1);
  assert.equal(fromAnsi.passed, 2);
});

test("prioritizes introduced regressions and resolved fixes over existing baseline findings", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "draft-diff-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const hook = "Hook111111111111111111111111111111111111111";
  const base = buildReceipt(
    {
      duplicates: 0,
      total_tx: 2,
      failed_tx: 1,
      pre_program_rejections: 0,
      programs: [],
      binary_check: null,
      failures: [{ test: "t_refusal", error: "InstructionError(0, Custom(4111))", reached_program: true, file: "t.rs", line: 10 }],
      cpi_privileges: [{ test: "t_hook", callee: hook, max_signers: 0, max_writables: 0 }],
      findings: [],
      all_findings: [
        {
          id: "broad_error_assertion:t_old:t.rs:5:Custom(1)",
          kind: "broad_error_assertion",
          confidence: "observation",
          regression: "baseline",
          test: "t_old",
          file: "t.rs",
          line: 5,
          observed: "Custom(1)",
          expected_hint: "Specific error",
          suggested_fix: "Check code",
          message: "existing observation",
        },
      ],
    },
    { declared_test_targets: 2, executed_test_targets: 2, passed: 5, failed: 0, ignored: 0, filtered_out: 0, skipped_targets: [] },
  );

  // Head keeps the existing observation and introduces refusal drift + CPI escalation + skipped target.
  const head = buildReceipt(
    {
      duplicates: 0,
      total_tx: 2,
      failed_tx: 1,
      pre_program_rejections: 0,
      programs: [],
      binary_check: null,
      failures: [{ test: "t_refusal", error: "InstructionError(0, Custom(4113))", reached_program: true, file: "t.rs", line: 10 }],
      cpi_privileges: [{ test: "t_hook", callee: hook, max_signers: 2, max_writables: 4 }],
      findings: [],
      all_findings: [...base.findings],
    },
    {
      declared_test_targets: 2,
      executed_test_targets: 1,
      passed: 4,
      failed: 0,
      ignored: 1,
      filtered_out: 0,
      skipped_targets: [{ package: "pkg", name: "onchain", required_features: ["testkit"] }],
    },
    { baseReceipt: base },
  );

  assert.equal(head.summary.status, "confirmed_issues");
  assert.equal(head.summary.blocking_count, 4); // refusal_drift + cpi_privilege_escalation + skipped + ignored
  assert.equal(head.summary.existing_count, 1);
  assert.equal(head.findings.find((f) => f.id.startsWith("broad_error_assertion:")).regression, "existing");

  const md = formatReceiptMarkdown(head, dir, true);
  assert.match(md, /^### ⚠️ This PR /);
  assert.match(md, /<details>[\s\S]*Existing on baseline[\s\S]*existing observation/);

  // A PR that fixes a prior confirmed issue reports a clean win with zero blocking findings.
  const baseWithBug = buildReceipt(
    {
      duplicates: 1, total_tx: 1, failed_tx: 1, pre_program_rejections: 1, programs: [], binary_check: null,
      failures: [], cpi_privileges: [], findings: [],
      all_findings: [{
        id: "pre_program_rejection:t_dup:t.rs:9:AlreadyProcessed",
        kind: "pre_program_rejection", confidence: "confirmed", regression: "baseline",
        test: "t_dup", file: "t.rs", line: 9, observed: "AlreadyProcessed", expected_hint: null,
        suggested_fix: "Refresh blockhash", message: "t_dup returned AlreadyProcessed before program ran.",
      }],
    },
    null,
  );
  const fixedHead = buildReceipt(
    { duplicates: 0, total_tx: 1, failed_tx: 0, pre_program_rejections: 0, programs: [], binary_check: null, failures: [], cpi_privileges: [], findings: [], all_findings: [] },
    null,
    { baseReceipt: baseWithBug },
  );
  assert.equal(fixedHead.summary.blocking_count, 0);
  assert.equal(fixedHead.summary.fixed_count, 1);
  assert.match(formatReceiptMarkdown(fixedHead, dir, true), /^### ✅ This PR resolved a prior test-integrity finding/);
});

test("patches LiteSVM source anchors cleanly and fails closed on missing anchors", () => {
  const sample = [
    "impl LiteSVM {",
    "    fn add_program_internal<const PREVERIFIED: bool>(&mut self) {",
    "        let program_id = program_id.into();",
    "    }",
    "    pub fn send_transaction(&mut self, tx: Tx) {",
    "        if let Err(tx_err) = tx_result {}",
    "    }",
    "    fn exec(&mut self) {",
    "        let inner_instructions = inner_instructions_list_from_instruction_trace(&ctx);",
    "    }",
    "}",
  ].join("\n");
  const patched = instrumentLiteSvmSource(sample);
  assert.match(patched, /#\[track_caller\]\n    pub fn send_transaction/);
  assert.match(patched, /crate::__draft_observe::program\(&program_id, program_bytes\)/);
  assert.match(patched, /crate::__draft_observe::tx\(__caller/);
  assert.match(patched, /is_instruction_account_signer/);
  assert.match(patched, /mod __draft_observe/);
  assert.throws(() => instrumentLiteSvmSource("fn unrelated() {}"), /Unsupported LiteSVM source/);
});

test("formatComment reports honest observed test receipt state", () => {
  const md = formatComment({
    kind: "deployed",
    changed: true,
    deployKind: "deploy",
    programId: LEASE.program_id,
    explorer: `https://explorer.solana.com/address/${LEASE.program_id}?cluster=devnet`,
    commitSha: "abcdef1234567890",
    binaryBytes: 1024,
    binarySha256: "a".repeat(64),
    leaseId: LEASE.id,
    expiresAt: LEASE.expires_at,
    persistent: false,
    testReceipt: {
      binary_check: { status: "loaded_and_invoked", invoked_tx_count: 8 },
      tests: { passed: 8 },
      summary: { confirmed_count: 0, observation_count: 2 },
    },
  });
  assert.match(md, /\| \*\*Tests\*\* \| Binary loaded & invoked \(8 tx\) · 8 passed · 2 observations \|/);
});

test("unknown check modes stop before a preview reservation", async (t) => {
  const { run, requests } = await deployFixture(t);
  await assert.rejects(run("prepare", { LITESVM_CHECK: "strcit" }), /litesvm-check/);
  assert.equal(requests.length, 0);
});

test("a missing LiteSVM check never uploads a binary in strict mode", async (t) => {
  const { run, requests } = await deployFixture(t);
  await assert.rejects(run("deploy", { LITESVM_CHECK: "strict", PATH: "" }), /LiteSVM/);
  assert.equal(requests.length, 0);
});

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
  const outputs = join(root, "outputs");
  const run = (command, env) => promisify(execFile)(process.execPath, [script, command], {
    env: { API_URL: apiUrl, LEASE_FILE: join(root, "lease.json"), WORKING_DIRECTORY: project,
      GITHUB_WORKSPACE: project, GITHUB_OUTPUT: outputs, SO_PATH: "test.so", COMMENT: "false", ...env },
    timeout: 5000,
  });
  const deploy = (idlPath = "") => run("deploy", { IDL_PATH: idlPath });
  const file = join(project, "test.json");
  writeFileSync(file, JSON.stringify({ instructions: [{ name: "check" }] }));
  return { requests, deploy, file, apiUrl, run, outputs, hash, project };
}

test("a mismatched prebuilt candidate stops before lease lookup or reservation", async (t) => {
  const { requests, run } = await deployFixture(t);
  await assert.rejects(run("prepare", { EXPECTED_SHA256: "0".repeat(64) }), /do not match expected build/);
  assert.deepEqual(requests, []);
});

test("the prebuilt digest covers padding and is rechecked after preparation", async (t) => {
  const { requests, run, hash, project } = await deployFixture(t, { unchanged: true });
  const env = { EXPECTED_SHA256: hash };
  await assert.rejects(run("prepare", { ...env, PAD_TO_MAX_BYTES: "true", MAX_BYTES: "32" }), /do not match expected build/);
  await run("prepare", env);
  writeFileSync(join(project, "test.so"), "a later rebuild");
  await assert.rejects(run("deploy", env), /do not match expected build/);
  assert.deepEqual(requests, ["GET /"]);
});

test("a preview exposes its link and reports when the expected build matched", async (t) => {
  const { run, hash, outputs, apiUrl } = await deployFixture(t);
  const { stdout } = await run("deploy", { EXPECTED_SHA256: hash });
  assert.match(stdout, /Matched expected SHA-256/);
  assert.ok(readFileSync(outputs, "utf8").includes(`preview-url=${apiUrl}/draft/p/${LEASE.program_id}\n`));
});

test("a build that needs the reserved ID checks its digest after compilation", async (t) => {
  const { run, requests, hash } = await deployFixture(t);
  const env = {
    EXPECTED_SHA256: hash,
    SO_PATH: "after.so",
    BUILD_CMD: 'test -n "$DRAFT_PROGRAM_ID" && cp test.so after.so',
  };
  await run("prepare", env);
  await run("deploy", env);
  assert.deepEqual(requests, ["GET /", "GET /", "PUT /", "GET /"]);
});

test("deploy only publishes an explicitly selected IDL after the binary is live", async (t) => {
  const { requests, deploy, apiUrl } = await deployFixture(t);
  const { stdout } = await deploy("test.json");
  assert.deepEqual(requests, ["GET /", "PUT /", "GET /", "PUT /idl"]);
  assert.ok(stdout.includes(`[Simulate](${apiUrl}/draft/p/${LEASE.program_id}#idl)`));
  assert.ok(!stdout.includes(LEASE.lease_secret));
  assert.doesNotMatch(stdout, /Matched expected SHA-256/);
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

test("a comparison updates only its own bot comment, leaving the preview and quoted markers alone", async () => {
  const marker = "<!-- 0tx-draft-compare -->";
  const bot = { login: "github-actions[bot]" };
  await upsertPrComment({
    repo: "0sumTX/0tx", prNumber: 7, token: "tok", marker, author: bot.login, body: marker + "\nfixed",
    fetchImpl: async (url, init) => {
      if (!init.method) return jsonRes([
        { id: 1, user: bot, body: COMMENT_MARKER },
        { id: 2, user: { login: "someone" }, body: marker },
        { id: 3, user: bot, body: marker + "\nfailed" },
      ]);
      assert.equal(init.method, "PATCH");
      assert.match(url, /\/issues\/comments\/3$/);
      return jsonRes({ id: 3 });
    },
  });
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
