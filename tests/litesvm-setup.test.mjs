import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../cli.mjs", import.meta.url));

function workspace(t, cargo) {
  const cwd = mkdtempSync(join(tmpdir(), "draft-setup-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  if (cargo) writeFileSync(join(cwd, "cargo"), "#!/bin/sh\n" + cargo, { mode: 0o755 });
  function failure(...args) {
    const result = spawnSync(process.execPath, [cli, "litesvm", ...args], {
      cwd, encoding: "utf8", env: { PATH: cwd },
    });
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.doesNotMatch(result.stderr, /ENOENT|Usage: node|Command failed:|SyntaxError/);
    return result.stderr;
  }
  return { cwd, failure };
}

test("missing Cargo tells the developer which tool the check needs", (t) => {
  assert.match(workspace(t).failure(), /Cargo.*PATH/);
});

test("an Anchor starter root gets a copyable next step without running a nested project", (t) => {
  const { cwd, failure } = workspace(t, 'echo "error: could not find Cargo.toml in this directory" >&2; exit 101');
  assert.match(failure(), /Cargo.toml/);
  assert.doesNotMatch(failure(), /cd anchor/);
  mkdirSync(join(cwd, "anchor"));
  writeFileSync(join(cwd, "anchor", "Cargo.toml"), "[workspace]");
  assert.match(failure("--strict"), /cd anchor && npx @0tx\/cli litesvm --strict/);
});

test("the locked check explains a missing or stale Cargo.lock", (t) => {
  const { failure } = workspace(t, 'echo "error: cannot create the lock file when --locked was passed" >&2; exit 101');
  assert.match(failure(), /Cargo.lock/);
});

test("a missing .so identifies the requested build and a way forward", (t) => {
  const metadata = JSON.stringify({ packages: [{ name: "litesvm", source: "registry+https://github.com/rust-lang/crates.io-index" }] });
  const { failure } = workspace(t, "echo '" + metadata + "'");
  assert.match(failure("--so", "vault.so"), /vault\.so.*build.*--so/i);
});

test("an invalid baseline fails before the check instead of inventing new findings", (t) => {
  const { cwd, failure } = workspace(t);
  for (const data of ["", "{}", "null", '{"schema":"0tx.litesvm.receipt.v1","findings":[null]}']) {
    writeFileSync(join(cwd, "bad.json"), data);
    assert.match(failure("--base", "bad.json"), /bad.json.*--receipt/);
  }
});

test("mistyped arguments direct the user to the public command", (t) => {
  const { failure } = workspace(t);
  assert.match(failure("--so", "--strict"), /--so.*path/);
  assert.match(failure("--typo"), /--typo.*npx @0tx\/cli litesvm --help/);
});
