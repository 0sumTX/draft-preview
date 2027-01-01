#!/usr/bin/env node
/**
 * Zero-dependency CLI for 0tx.io/draft:
 *   npx @0tx/cli deploy <file.so> [--build "<cmd>"] [--idl <idl.json>] [--max-bytes <n>] [--lease .draft-lease.json]
 *   npx @0tx/cli idl <idl.json>
 *   npx @0tx/cli fund-tester <devnet_pubkey>
 *   npx @0tx/cli extend
 *   npx @0tx/cli status
 *   npx @0tx/cli close
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  closeLease,
  extendLease,
  fundTesterWallet,
  padBinary,
  prepareLease,
  uploadAndWait,
  uploadIdlFile,
  uploadReceiptFile,
  validateLease,
  verifyProgram,
} from "./lib.mjs";

const LITESVM_FLAGS = `    --strict                Exit 2 on confirmed test-integrity issues or PR regressions
    --so <program.so>       Verify whether this deploy binary was loaded and invoked in tests
    --idl <idl.json>        Decode custom program error codes using an Anchor/Codama IDL
    --receipt <out.json>    Write machine-readable receipt JSON (0tx.litesvm.receipt.v1)
    --base <base.json>      Compare against a baseline receipt to prioritize PR regressions
    --manifest-only         Audit Cargo [[test]] targets without instrumenting LiteSVM
    --cargo-output <log>    With --manifest-only, read a saved Cargo test log
    -- <cargo test args>    Pass trailing arguments to cargo test`;

const USAGE = `Draft by 0tx · Solana releases and devnet previews
https://0tx.io/draft

Start in a Git checkout
  npx @0tx/cli              Review this repo locally without building or running its code

Check a release
  preflight                 Check deploys, CLI versions, RPC limits, rent and v0 builders
  preflight --demo          Compare six recorded local upgrades
  runtime <old.so> <new.so> Test a larger upgrade locally with and without ExtendProgram
    --workflow "<name>"     Start a named set of commands. Repeat for up to eight workflows
    --test "<cmd>"          Required local upgrade command for this workflow
    --base "<cmd>"          Optional reference for this workflow and the same two builds
    --fail-on-regression    Fail on a new local regression. Requires --base for each workflow
    --balance-sol <amount>  Set the temporary payer's starting SOL on every local ledger
    --cluster <cluster>     Read finalized status on devnet or mainnet-beta (default offline)
  events <program> <reader> Compare Anchor events (.rs or IDL) with a reader IDL

Test a build
  litesvm                   Catch passing tests that accept a failure before a program runs
${LITESVM_FLAGS}
  check                     Review committed Solana RPC tests and print Markdown for a PR
    --base <ref>            Compare changed tests with the branch point (e.g. upstream/main)
    --repo <owner/repo>     Link to the exact lines in the fork at HEAD

Share a devnet preview
  init                      Add .github/workflows/draft-preview.yml to this repository
  deploy <program.so>       Deploy or upgrade a program on devnet and verify its bytes
    --build "<cmd>"         Build after reserving DRAFT_PROGRAM_ID
    --idl <path.json>       Upload Anchor/Codama IDL JSON after deploy
    --receipt <path.json>   Upload LiteSVM execution receipt JSON (0tx.litesvm.receipt.v1) after deploy
    --expected-sha256 <hex> Check local and uploaded bytes against this SHA-256 digest
    --max-bytes <int>       Upload cap for a new ID in bytes (default 524288, maximum 2097152)
    --pad                   Zero-pad .so to --max-bytes
  verify                    Compare the deployed bytes with the active lease
  idl <path.json>           Upload Anchor/Codama IDL JSON to the active lease (hosted publicly with CORS)
  receipt <path.json>       Upload LiteSVM execution receipt JSON to the active lease preview page

Manage a preview
  fund-tester <pubkey>      Request one devnet drip per deployed lease (shares drip limits)
  extend                    Renew a deployed free Action lease in its final 72 hours (twice per ID)
  status                    Show current lease status, fronted rent, and links
  close                     Close the lease early, reclaim devnet SOL rent, and delete local lease file

Preview lifetime
  Upload within an hour to keep your ID. Run status to see when it expires.
  CLI previews start at 7 days for --max-bytes up to 65536, otherwise 1 day.
  A one-day preview can last 7 days if two successful devnet transactions call
  your program at least an hour apart on day one.
  GitHub previews start at 7 days with two 7-day renewals.

Options
  -h, --help                Show usage (use litesvm --help or preflight --help for command help)
  -v, --version             Print the installed 0tx version
  --lease <path>            Lease credentials. Keep .draft-lease.json out of Git.
  --api-url <url>           Override API base URL (default: https://0tx.io)
`;

const LITESVM_USAGE = `Draft by 0tx · Check passing LiteSVM tests locally

  npx @0tx/cli litesvm --strict

Run where cargo test --locked works (Cargo.toml, often in anchor/).
Use one locked crates.io version of LiteSVM. Build first if tests load a .so.
Draft runs your tests locally. It does not deploy or upload results.

  npx @0tx/cli litesvm --strict --so target/deploy/my_program.so
${LITESVM_FLAGS}

Exit codes
  0  Check completed with no blocking findings. Without --strict, findings are advisory.
  1  Setup, Cargo or check failed.
  2  Strict mode blocked a confirmed finding. With --base, only new issues block.
`;

function hasHelpFlag(args, valueOptions = []) {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") return false;
    if (a === "-h" || a === "--help") return true;
    if (valueOptions.includes(a) && args[i + 1] !== "--") i++;
  }
  return false;
}

function parseArgs(argv) {
  const pos = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--pad" || a === "-h" || a === "--help") {
      flags[a.replace(/^-+/, "")] = true;
    } else if (a.startsWith("--")) {
      const k = a.slice(2);
      assert(i + 1 < argv.length, `Missing value for --${k}`);
      flags[k] = argv[++i];
    } else {
      pos.push(a);
    }
  }
  return { cmd: pos[0], arg: pos[1], flags };
}

function readLeaseFile(path) {
  if (!existsSync(path)) return undefined;
  return validateLease(JSON.parse(readFileSync(path, "utf8")));
}

function requireLease(path) {
  const lease = readLeaseFile(path);
  assert(lease, `No lease file found at ${path}. Run 'deploy' first.`);
  return lease;
}

function printHint(hint) {
  if (!hint || typeof hint.message !== "string" || !hint.message) return;
  const separator = hint.trigger === "activity_extended" ? "\n\n" : " ";
  const head = typeof hint.headline === "string" && hint.headline ? hint.headline + separator : "";
  const contact = typeof hint.contact === "string" && hint.contact ? ` (${hint.contact})` : "";
  console.log(`\n${head}${hint.message}${contact}`);
}

async function main() {
  const rawArgs = process.argv.slice(2);
  if (rawArgs.length === 1 && (rawArgs[0] === "--version" || rawArgs[0] === "-v")) {
    console.log(JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")).version);
    return;
  }
  if (rawArgs[0] === "help" && rawArgs[1] === "litesvm") {
    console.log(LITESVM_USAGE);
    return;
  }
  if (!rawArgs.length || rawArgs[0] === "preflight" || rawArgs[0] === "compat") {
    try {
      const { compat } = await import("./compat.mjs");
      console.log(compat(rawArgs.slice(1), { brief: !rawArgs.length }));
    } catch (err) {
      console.error("Draft · Check incomplete · " + err.message);
      process.exitCode = 2;
    }
    return;
  }
  if (rawArgs[0] === "runtime") {
    const runtimeArgs = rawArgs.slice(1);
    if (hasHelpFlag(runtimeArgs, ["--workflow", "--test", "--base", "--cluster", "--balance-sol"])) {
      console.log(USAGE);
      return;
    }
    try {
      const { runtime } = await import("./runtime.mjs");
      process.exitCode = await runtime(runtimeArgs);
    } catch (err) {
      console.error("Draft · Runtime check incomplete · " + err.message);
      process.exitCode = 2;
    }
    return;
  }
  if (rawArgs[0] === "litesvm") {
    const litesvmArgs = rawArgs.slice(1);
    if (hasHelpFlag(litesvmArgs, ["--so", "--idl", "--receipt", "--base", "--cargo-output"])) {
      console.log(LITESVM_USAGE);
      return;
    }
    const script = fileURLToPath(new URL("./litesvm.mjs", import.meta.url));
    const child = spawnSync(process.execPath, [script, ...litesvmArgs], { stdio: "inherit" });
    process.exitCode = child.status ?? 1;
    return;
  }

  if (rawArgs[0] === "events") {
    if (hasHelpFlag(rawArgs.slice(1))) {
      console.log(USAGE);
      return;
    }
    if (rawArgs.length !== 3) {
      console.error("Usage: events <events.rs|program.json> <reader.json>");
      process.exitCode = 2;
      return;
    }
    const { checkEvents, describeEvents } = await import("./event-source.mjs");
    const result = checkEvents(process.cwd(), rawArgs[1], rawArgs[2]);
    console.log(`Draft · ${result.status} · ${describeEvents(result)}`);
    process.exitCode = result.status === "matched" ? 0 : result.status === "mismatch" ? 1 : 2;
    return;
  }

  const { cmd, arg, flags } = parseArgs(rawArgs);
  if (!cmd || flags.h || flags.help || cmd === "help") {
    console.log(USAGE);
    return;
  }

  if (cmd === "init") {
    assert(rawArgs.length === 1, "Usage: init");
    const root = realpathSync(execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim());
    const dir = resolve(root, ".github", "workflows");
    for (const path of [resolve(root, ".github"), dir]) {
      if (!existsSync(path)) mkdirSync(path);
      assert(realpathSync(path) === path, "Refusing to install through a symlink");
    }
    const target = resolve(dir, "draft-preview.yml");
    const template = readFileSync(new URL("./draft-preview.yml", import.meta.url), "utf8");
    if (existsSync(target)) {
      assert(realpathSync(target) === target && readFileSync(target, "utf8") === template, "A different .github/workflows/draft-preview.yml already exists. Keeping it unchanged.");
      console.log("Draft preview workflow already installed.");
      return;
    }
    writeFileSync(target, template, { flag: "wx" });
    console.log("Added .github/workflows/draft-preview.yml. Commit it to enable public devnet previews on same-repo PRs.");
    return;
  }

  if (cmd === "check") {
    assert(!arg && Object.keys(flags).every(k => k === "base" || k === "repo"), "Usage: check [--base ref] [--repo owner/repo]");
    const { checkLocal } = await import("./check.mjs");
    console.log(checkLocal(flags.base, flags.repo));
    return;
  }

  const apiUrl = (flags["api-url"] || process.env.DRAFT_API_URL || "https://0tx.io").replace(/\/+$/, "");
  const leasePath = resolve(flags.lease || ".draft-lease.json");

  if (cmd === "deploy") {
    assert(arg, "Usage: deploy <path/to/program.so> [--build \"<cmd>\"] [--idl <idl.json>]");
    const maxBytes = flags["max-bytes"] ? Number(flags["max-bytes"]) : undefined;
    if (maxBytes !== undefined) assert(Number.isInteger(maxBytes) && maxBytes > 0, "--max-bytes must be a positive integer");

    const existing = readLeaseFile(leasePath);
    const { lease, created } = await prepareLease({ apiUrl, existingLease: existing, maxBytes });
    if (created || lease.expires_at !== existing?.expires_at || !existsSync(leasePath)) {
      writeFileSync(leasePath, JSON.stringify(lease, null, 2) + "\n", { mode: 0o600 });
    }
    console.log(created ? `Reserved new lease ${lease.id} (${lease.program_id})` : `Reusing lease ${lease.id} (${lease.program_id})`);

    if (flags.build) {
      console.log(`Running build with DRAFT_PROGRAM_ID=${lease.program_id}...`);
      const child = spawnSync("bash", ["-euo", "pipefail", "-c", flags.build], {
        stdio: "inherit",
        env: { ...process.env, DRAFT_PROGRAM_ID: lease.program_id },
      });
      if (child.status !== 0) throw new Error(`Build exited with status ${child.status ?? "unknown"}`);
    }

    const soPath = resolve(arg);
    assert(existsSync(soPath), `Compiled .so binary not found at ${soPath}`);
    const binary = padBinary(readFileSync(soPath), { maxBytes, padToMaxBytes: Boolean(flags.pad) });

    console.log(`Uploading ${binary.length} bytes to ${apiUrl}...`);
    const out = await uploadAndWait({ apiUrl, lease, binary, expectedSha256: flags["expected-sha256"] });
    console.log(`Upload integrity: ${out.uploadVerification}`);
    const s = out.status;
    console.log(`\nStatus:       ${out.changed ? `deployed (${s.last_deploy_kind ?? "deploy"})` : "unchanged"}`);
    console.log(`Program ID:   ${lease.program_id}`);
    console.log(`Preview URL:  ${s.preview_url ?? `${apiUrl}/draft/p/${lease.program_id}`}`);
    console.log(`Explorer:     ${s.explorer ?? `https://explorer.solana.com/address/${lease.program_id}?cluster=devnet`}`);
    if (s.last_deploy_explorer) console.log(`Deploy Tx:    ${s.last_deploy_explorer}`);
    if (s.rent_fronted_sol) console.log(`Rent Fronted: ${s.rent_fronted_sol} devnet SOL (0 SOL paid by you)`);
    console.log(`Expires:      ${lease.expires_at}`);
    console.log(`Lease File:   ${leasePath} (keep out of git)`);

    if (flags.idl) {
      const idlObj = JSON.parse(readFileSync(resolve(flags.idl), "utf8"));
      const idlRes = await uploadIdlFile({ apiUrl, lease, idl: idlObj });
      console.log(`Hosted IDL:   ${idlRes.idl_url}`);
    }
    if (flags.receipt) {
      const receiptObj = JSON.parse(readFileSync(resolve(flags.receipt), "utf8"));
      const receiptRes = await uploadReceiptFile({ apiUrl, lease, receipt: receiptObj });
      console.log(`Test Receipt: ${receiptRes.receipt_url}`);
    }
    if (s.hint?.trigger === "activity_extended" ? lease.expires_at !== existing?.expires_at : out.changed) printHint(s.hint);
    return;
  }

  if (cmd === "idl") {
    assert(arg, "Usage: idl <path/to/idl.json>");
    const lease = requireLease(leasePath);
    const idlObj = JSON.parse(readFileSync(resolve(arg), "utf8"));
    const res = await uploadIdlFile({ apiUrl, lease, idl: idlObj });
    console.log(`Hosted IDL live at: ${res.idl_url}`);
    return;
  }

  if (cmd === "receipt") {
    assert(arg, "Usage: receipt <path/to/receipt.json>");
    const lease = requireLease(leasePath);
    const receiptObj = JSON.parse(readFileSync(resolve(arg), "utf8"));
    const res = await uploadReceiptFile({ apiUrl, lease, receipt: receiptObj });
    console.log(`Test receipt live at: ${res.receipt_url} (preview: ${res.preview_url}#receipt-card)`);
    return;
  }

  if (cmd === "fund-tester") {
    assert(arg, "Usage: fund-tester <devnet-wallet-address>");
    const lease = requireLease(leasePath);
    const res = await fundTesterWallet({ apiUrl, lease, address: arg });
    console.log(`Funded tester ${arg}: ${res.sol} devnet SOL`);
    console.log(`Transaction: ${res.devnet_tx}`);
    if (res.explorer) console.log(`Explorer: ${res.explorer}`);
    return;
  }

  if (cmd === "extend") {
    const lease = requireLease(leasePath);
    const updated = await extendLease({ apiUrl, lease });
    const next = { ...lease, expires_at: updated.expires_at };
    writeFileSync(leasePath, JSON.stringify(next, null, 2) + "\n", { mode: 0o600 });
    console.log(`Extended lease ${lease.id} — new expiry: ${updated.expires_at}`);
    printHint(updated.hint);
    return;
  }

  if (cmd === "verify") {
    const lease = requireLease(leasePath);
    const v = await verifyProgram({ apiUrl, lease });
    console.log(JSON.stringify(v, null, 2));
    if (!v.verified) process.exitCode = 1;
    return;
  }

  if (cmd === "status") {
    const lease = requireLease(leasePath);
    const res = await fetch(`${apiUrl}/draft/v1/programs/${lease.id}`);
    const body = await res.json();
    console.log(JSON.stringify(body, null, 2));
    return;
  }

  if (cmd === "close") {
    const lease = requireLease(leasePath);
    const res = await closeLease({ apiUrl, lease });
    if (existsSync(leasePath)) unlinkSync(leasePath);
    console.log(
      res.recoveredSol
        ? `Closed lease ${lease.id} — reclaimed ${res.recoveredSol} devnet SOL`
        : `Close queued for lease ${lease.id} (status: ${res.status})`,
    );
    return;
  }

  throw new Error(`Unknown command "${cmd}". Run with --help for usage.`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
