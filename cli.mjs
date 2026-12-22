#!/usr/bin/env node
/**
 * Zero-dependency CLI for 0tx.io/draft:
 *   npx github:0sumTX/draft-preview litesvm [--strict] [--so <file.so>] [--receipt <out.json>] [--base <base.json>] [-- <cargo test args>]
 *   npx github:0sumTX/draft-preview deploy <file.so> [--build "<cmd>"] [--idl <idl.json>] [--max-bytes <n>] [--lease .draft-lease.json]
 *   npx github:0sumTX/draft-preview idl <idl.json>
 *   npx github:0sumTX/draft-preview fund-tester <devnet_pubkey>
 *   npx github:0sumTX/draft-preview extend
 *   npx github:0sumTX/draft-preview status
 *   npx github:0sumTX/draft-preview close
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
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
  validateLease,
} from "./lib.mjs";

const USAGE = `0tx draft CLI — deploy Solana programs to devnet with 0 SOL (https://0tx.io/draft)

Commands:
  litesvm                 Run locked Cargo LiteSVM tests and emit an execution + binary receipt
    --strict              Exit 2 on confirmed test-integrity issues or PR regressions
    --so <program.so>     Verify whether this deploy binary was loaded and invoked in tests
    --idl <idl.json>      Decode custom program error codes using an Anchor/Codama IDL
    --receipt <out.json>  Write machine-readable receipt JSON (0tx.litesvm.receipt.v1)
    --base <base.json>    Compare against a baseline receipt to prioritize PR regressions
    --manifest-only       Audit Cargo [[test]] targets without instrumenting LiteSVM
  deploy <program.so>       Reserve (or reuse) a devnet lease, deploy/upgrade .so, print Explorer + preview links
    --build "<cmd>"         Run build command after reserving DRAFT_PROGRAM_ID
    --idl <path.json>       Upload Anchor/Codama IDL JSON after deploy
    --max-bytes <int>       Reserve size upper bound in bytes
    --pad                   Zero-pad .so to --max-bytes
  idl <path.json>           Upload Anchor/Codama IDL JSON to the active lease (hosted publicly with CORS)
  fund-tester <pubkey>      Request one devnet drip per deployed lease (shares drip limits)
  extend                    Extend the active lease (up to 30 days from now)
  status                    Show current lease status, fronted rent, and links
  close                     Close the lease early, reclaim devnet SOL rent, and delete local lease file

Options:
  --lease <path>            Lease credential file (default: .draft-lease.json; keep gitignored!)
  --api-url <url>           Override API base URL (default: https://0tx.io)
`;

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

async function main() {
  const rawArgs = process.argv.slice(2);
  if (rawArgs[0] === "litesvm") {
    const script = fileURLToPath(new URL("./litesvm.mjs", import.meta.url));
    const child = spawnSync(process.execPath, [script, ...rawArgs.slice(1)], { stdio: "inherit" });
    process.exitCode = child.status ?? 1;
    return;
  }

  const { cmd, arg, flags } = parseArgs(rawArgs);
  if (!cmd || flags.h || flags.help || cmd === "help") {
    console.log(USAGE);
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
    if (created || !existsSync(leasePath)) {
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
