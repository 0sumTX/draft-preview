// Run from either the standalone Action checkout or the 0tx monorepo.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const draft = fileURLToPath(new URL("../../index.mjs", import.meta.url));
const repair = "96bae4dab06bf0a405c69ac69f3c74ddb4702a13";
const cases = [
  // Program revision, expected outcome, then optional downstream revision and contracts pin.
  ["Before #1505", "856d933c8b11dd635bded5889c504973cb80e6f3", "matched"],
  ["#1505 head", "429ae9b6e0a273d45dacdbd34f5ca99ad77b00e7", "mismatch"],
  ["Before #1720", "b7fdf709945b7f3ba111d40edadb2fdf527f2b07", "mismatch"],
  ["#1720 head", repair, "matched"],
  ["Before #976", repair, "mismatch",
    "ee12b107bfe3c9ac2414fedd6d21b2d77ff3c72d", "90043607d9119fc134a719f692f4536115d405a0"],
  ["#976 head", repair, "matched",
    "4771956e04022b7c0e84d3317145c6d7cf437eea", "e10a401a98b1e352602a2652ab243d735af4c24d"],
];

async function source(repo, sha, file) {
  let url = `https://raw.githubusercontent.com/smartcontractkit/${repo}/${sha}/${file}`;
  try {
    const signal = AbortSignal.timeout(15000);
    let response = await fetch(url, { signal });
    // GitHub's raw CDN occasionally returns 503 for uncached revisions.
    if (response.status >= 500) {
      url = `https://api.github.com/repos/smartcontractkit/${repo}/contents/${file}?ref=${sha}`;
      response = await fetch(url, { signal, headers: { Accept: "application/vnd.github.raw+json" } });
    }
    if (!response.ok) throw new Error("HTTP " + response.status);
    return await response.text();
  } catch (error) {
    throw new Error("Cannot read pinned source " + url, { cause: error });
  }
}

const work = mkdtempSync(join(tmpdir(), "draft-chainlink-"));
try {
  console.log("Revision        Compared   Draft    Reader pin    First difference");
  let finding;
  for (const [label, program, expected, consumer, contracts = program] of cases) {
    const [rust, idl, manifest] = await Promise.all([
      source("chainlink-solana", program, "contracts/programs/keystone-forwarder/src/events.rs"),
      source("chainlink-solana", contracts, "contracts/idl/keystone_forwarder.json"),
      consumer && source("capabilities", consumer, "chain_capabilities/solana/go.mod"),
    ]);
    if (consumer) {
      const pins = manifest.matchAll(/^\s*github\.com\/smartcontractkit\/chainlink-solana\/contracts\s+v0\.0\.0-\d{14}-([a-f0-9]{12})\s*$/gm);
      assert.deepEqual(Array.from(pins, m => m[1]), [contracts.slice(0, 12)], label + " contracts pin");
    }

    writeFileSync(join(work, "events.rs"), rust);
    writeFileSync(join(work, "keystone_forwarder.json"), idl);
    const output = join(work, label + ".out");
    const run = spawnSync(process.execPath, [draft, "verify"], {
      cwd: work, encoding: "utf8",
      env: { PATH: process.env.PATH, COMMENT: "false", GITHUB_OUTPUT: output,
        EVENT_SOURCE: "events.rs", READER_IDL: "keystone_forwarder.json" },
    });
    if (run.error) throw run.error;
    const details = label + "\n" + run.stdout + run.stderr;
    const outputs = readFileSync(output, "utf8");
    const layout = JSON.parse(outputs.match(/^event-layout=(.+)$/m)?.[1] ?? "null");
    const verdict = outputs.match(/^verify-status=(\w+)$/m)?.[1];
    const match = expected === "matched";
    assert.equal(layout?.status, expected, details);
    assert.equal(layout.compared, 6, details);
    assert.equal(layout.total, 6, details);
    assert.equal(run.status, match ? 0 : 1, details);
    assert.equal(verdict, match ? "passed" : "failed", details);
    let difference = "–";
    if (!match) {
      assert.equal(layout.path, "ReportProcessed.result", details);
      assert.equal(layout.programBytes, 104, details);
      assert.equal(layout.readerBytes, 105, details);
      difference = `${layout.path} (${layout.programBytes} vs ${layout.readerBytes} bytes)`;
      finding = run.stdout.match(/^## Draft .+$/m)[0];
    }
    console.log(`${label.padEnd(16)}${layout.compared}/${layout.total}        ${verdict}   ${contracts.slice(0, 12)}  ${difference}`);
  }
  console.log("\n" + finding);
  console.log("All six results reproduced, including three expected failures.");
} finally {
  rmSync(work, { recursive: true, force: true });
}
