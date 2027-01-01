import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), "draft-help-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const cli = fileURLToPath(new URL("../cli.mjs", import.meta.url));
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf8", env: { PATH: cwd } });
  return { cwd, run };
}

test("LiteSVM help gives the first command without requiring Cargo or creating a receipt", (t) => {
  const { run, cwd } = fixture(t);
  for (const args of [["litesvm", "--help"], ["litesvm", "--receipt", "out.json", "-h"], ["help", "litesvm"]]) {
    const result = run(...args);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /npx @0tx\/cli litesvm --strict\n/);
    assert.match(result.stdout, /Cargo\.toml[\s\S]*crates\.io[\s\S]*--so[\s\S]*Exit codes/);
  }
  assert.deepEqual(readdirSync(cwd), []);
});

test("Cargo passthrough and flag values do not request CLI help", (t) => {
  const { run } = fixture(t);
  assert.match(run("litesvm", "--", "--help").stderr, /Cargo is required/);
  assert.match(run("litesvm", "--base", "-h").stderr, /Cannot use -h/);
  assert.equal(run("runtime", "--test", "--help").status, 2);
});

test("help works before opening a project, calling Git or reading a lease", (t) => {
  const { run, cwd } = fixture(t);
  for (const cmd of ["events", "runtime", "preflight", "compat", "check", "init", "close", "deploy"]) {
    const result = run(cmd, "--help");
    assert.equal(result.status, 0, cmd + " " + result.stderr);
    assert.match(result.stdout, /Draft by 0tx/);
  }
  assert.deepEqual(readdirSync(cwd), []);
});
