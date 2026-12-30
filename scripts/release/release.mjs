// Check the actual npm payload from a standalone Draft commit. No publish step.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const [checkout, output, quicknode, developers] = process.argv.slice(2);
assert(checkout && output && !!quicknode === !!developers,
  "Usage: node release.mjs STANDALONE NEW_OUTPUT_DIR [QUICKNODE_REPO DEVELOPERS_REPO]");
const out = resolve(output);
const pins = JSON.parse(readFileSync(new URL("pins.json", import.meta.url)));
const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const json = (name, value) => writeFileSync(join(out, name), JSON.stringify(value, null, 2) + "\n");
const sha = git(checkout, "rev-parse", "HEAD");
assert.equal(git(checkout, "rev-parse", "--show-prefix"), "", "Use the standalone Git root");
assert.equal(git(checkout, "status", "--porcelain"), "", "Commit the reviewed files in an isolated checkout first");
const pkg = JSON.parse(git(checkout, "show", "HEAD:package.json"));
assert.equal(pkg.name, "@0tx/cli", "Expected standalone Draft");
assert.equal(pkg.bin?.["0tx"], "./cli.mjs");
mkdirSync(out, { mode: 0o700 });
const temp = mkdtempSync(join(tmpdir(), "draft-release-"));

function fixture(local, repo, commit) {
  const dir = local || join(temp, repo.split("/")[0]);
  if (!local) {
    git(temp, "init", "-q", dir);
    git(dir, "fetch", "-q", "--no-tags", "--depth=1", "https://github.com/" + repo + ".git", commit);
    git(dir, "checkout", "-q", "--detach", commit);
  }
  assert.equal(git(dir, "rev-parse", "HEAD"), commit, "Wrong revision for " + repo);
  return dir;
}

// QuickNode's framework projects contain no JS/TS. Use the packaged parser
// directly here so the eight-line CLI display limit cannot hide a lost match.
async function checkBuilders(dir, installed) {
  const parser = join(installed, "src/compatibility/javascript.mjs");
  const { inspectJS } = await import(pathToFileURL(existsSync(parser) ? parser : join(installed, "compat-js.mjs")));
  const files = git(dir, "ls-tree", "-r", "--name-only", pins.developers).split("\n").filter(f => /\.[cm]?[jt]sx?$/.test(f));
  const expected = [], actual = [], control = [];
  const call = "createTransactionMessage({ version: 0 })";
  for (const file of files) {
    const source = execFileSync("git", ["show", pins.developers + ":" + file], { cwd: dir, encoding: "utf8" });
    source.split("\n").forEach((line, i) => {
      if (line.trim() === call + ",") expected.push(file + ":" + (i+1) + " · createTransactionMessage · test file");
    });
    const collect = list => (group, text) => {
      if (group === "v0Builders") list.push(text);
    };
    inspectJS(file, source, collect(actual));
    if (source.includes(call)) inspectJS(file, source.replaceAll(call, call.replace("0", "1")), collect(control));
  }
  json("builders.json", { commit: pins.developers, files: files.length, expected, actual, control });
  assert.equal(files.length, 141);
  assert.equal(expected.length, 66);
  assert.deepEqual(actual, expected, "Review v0 builder locations in builders.json");
  assert.deepEqual(control, [], "The v1 control still reports a v0 builder");
  return { files: files.length, v0: actual.length, v1FalsePositives: control.length };
}

async function checkPackage() {
  const examples = fixture(quicknode, "quicknode/solana-program-examples", pins.quicknode);
  const js = fixture(developers, "solana-developers/program-examples", pins.developers);
  const source = join(temp, "source"), clean = join(temp, "clean");
  mkdirSync(source);
  mkdirSync(clean);
  // An ignored local file must never become part of a release.
  const archive = join(temp, "source.tar");
  // Preserve Git's executable bits and keep tarball modes independent of local umask.
  git(checkout, "-c", "tar.umask=0022", "archive", "--format=tar", "--output=" + archive, sha);
  execFileSync("tar", ["-xpf", archive, "-C", source]);
  const npm = (cwd, ...args) => execFileSync("npm", [...args, "--offline", "--ignore-scripts"], {
    cwd, encoding: "utf8", env: { ...process.env, npm_config_cache: join(temp, "cache") }
  });
  const [pack] = JSON.parse(npm(source, "pack", "--json", "--pack-destination", out));
  const tarball = join(out, pack.filename);
  const digest = createHash("sha256").update(readFileSync(tarball)).digest("hex");
  console.log("Draft", pkg.version, sha, "SHA-256", digest);
  writeFileSync(join(clean, "package.json"), '{"private":true}\n');
  npm(clean, "install", "--no-audit", "--no-fund", "--package-lock=false", tarball);
  const installed = join(clean, "node_modules", pkg.name);
  for (const { path } of pack.files) {
    assert(readFileSync(join(source, path)).equals(readFileSync(join(installed, path))), "Package differs from commit: " + path);
  }
  const cli = join(installed, "cli.mjs");
  assert.equal(execFileSync(join(clean, "node_modules/.bin/0tx"), ["--version"], { cwd: clean, encoding: "utf8" }).trim(), pkg.version);
  assert.match(execFileSync(process.execPath, [cli, "preflight", "--demo"], { cwd: clean, encoding: "utf8" }), /Recorded demo/);
  const runner = fileURLToPath(new URL("run.mjs", import.meta.url));
  execFileSync(process.execPath, [runner, examples, join(out, "quicknode"), cli, "preflight"], { stdio: "inherit" });
  const { stats, scanner } = JSON.parse(readFileSync(join(out, "quicknode/report.json")));
  const modules = pack.files.map(f => f.path).filter(path => path.endsWith(".mjs"));
  assert.deepEqual(Object.keys(scanner).sort(), modules.sort(), "Missing module hashes in QuickNode evidence");
  const builders = await checkBuilders(js, installed);
  assert.equal(git(checkout, "rev-parse", "HEAD"), sha, "Candidate changed during verification");
  const result = { sha, version: pkg.version, tarball: pack.filename, sha256: digest, node: process.version,
    packageFiles: pack.files.length, pins, quicknode: stats, builders };
  json("passed.json", result);
  console.log("Packed CLI passed both corpora", builders, join(out, "passed.json"));
}

try {
  await checkPackage();
} catch (error) {
  console.error("Draft release check failed for", sha, error.message);
  process.exitCode = 1;
} finally {
  rmSync(temp, { recursive: true, force: true });
}
