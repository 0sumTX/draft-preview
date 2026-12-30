// One CLI invocation per project keeps shared Anchor.toml pins and tests together.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const [root, out, path = fileURLToPath(new URL("../../../actions/draft-preview/cli.mjs", import.meta.url)), command = "compat"] = process.argv.slice(2);
assert(root && out && ["compat", "preflight"].includes(command),
  "Usage: node run.mjs QUICKNODE_CHECKOUT NEW_OUTPUT_DIRECTORY [CLI_MODULE [compat|preflight]]");
const cli = resolve(path);
assert(!existsSync(out), "Choose a new output directory");
const { quicknode: commit } = JSON.parse(readFileSync(new URL("pins.json", import.meta.url), "utf8"));
const repo = "https://github.com/quicknode/solana-program-examples";
const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
assert.equal(git("rev-parse", "HEAD"), commit, "Wrong QuickNode revision");
assert.equal(git("rev-parse", "--show-prefix"), "", "Start at the QuickNode root");
assert.equal(git("status", "--porcelain", "--ignored", "-uall"), "", "Use a clean checkout without build outputs");
const trees = new Map(git("ls-tree", "-d", "-r", "HEAD").split("\n").map(line => {
  const [info, name] = line.split("\t");
  return [name, info.split(" ")[2]];
}));
const files = git("ls-tree", "-r", "--name-only", "HEAD").split("\n");
const read = file => readFileSync(join(root, file), "utf8");
const scan = dir => execFileSync(process.execPath, [cli, command], { cwd: join(root, dir), encoding: "utf8", timeout: 30000 });
const crates = files.filter(f => f.endsWith("/Cargo.toml") && /^crate-type\s*=\s*\[.*"cdylib"/m.test(read(f)));
const ci = readFileSync(new URL("ci.tsv", import.meta.url), "utf8").trim().split("\n").slice(1);
const projects = [];
const programs = [];
const csv = [["lesson", "framework", "crate", "program_source", "project", "draft_checked_files",
  "expected_files", "cli_pin", "pin_source", "scan_comparison", "quicknode_ci", "quicknode_job", "tested_commit"]];

for (const row of ci) {
  const [project, tree, testedCommit, run, job, line, passed, ignored] = row.split("\t");
  assert.equal(trees.get(project), tree, project);
  const lesson = dirname(project);
  const framework = { "anchor-v1": "Anchor v1", anchor: "Anchor v2", quasar: "Quasar" }[project.slice(lesson.length + 1)];
  assert(framework && Number(passed) > 0, project);
  const members = crates.filter(f => f.startsWith(project + "/"));
  assert(members.length, project);
  // This exact revision contains only Rust, Anchor.toml and two YAML lockfiles in the projects.
  const expected = files.filter(f => f.startsWith(project + "/") && /(?:\/Anchor\.toml|\.rs|\.yaml)$/.test(f)).length;
  const anchor = framework !== "Quasar";
  const location = anchor ? read(project + "/Anchor.toml").split("\n").indexOf('solana_version = "4.3.2"') + 1 : 0;
  if (anchor) assert(location, project);
  const pinSource = anchor ? repo + "/blob/" + commit + "/" + project + "/Anchor.toml#L" + location : "";
  const output = scan(project);
  const checked = Number(output.match(/· (\d+) files? checked/)?.[1]);
  const match = output.match(/^  Anchor\.toml:(\d+) · CLI ([\d.]+) pin$/m);
  const pin = match?.[2] ?? "";
  const changes = [];
  if (checked !== expected || /Partial|Additional matches omitted/.test(output)) changes.push("coverage");
  if (pin !== (anchor ? "4.3.2" : "") || Number(match?.[1] ?? 0) !== location) changes.push("pin");
  const empty = project === "tokens/pda-mint-authority/quasar";
  const expectedAdvisory = anchor ? "SIMD-0685" : empty ? "SIMD-0437" : "";
  if ((output.match(/SIMD-\d+/g) ?? []).join() !== expectedAdvisory) changes.push("advisories");
  // The fixture funds a zero-data account. A per-byte estimate here would be wrong.
  if (empty && !/^  tests\/pda_mint_authority\.rs:18 · 890,880 lamports for an empty account · test file$/m.test(output))
    changes.push("empty account deposit");
  const evidence = testedCommit === commit ? "same commit" : "earlier commit, identical project tree";
  const jobUrl = repo + "/actions/runs/" + run + "/job/" + job;
  const upstream = { evidence, testedCommit, tree, jobUrl, logLine: +line, passed: +passed, ignored: +ignored };
  projects.push({ project, framework, checked, expected, pin, pinSource, changes, upstream, output });
  for (const file of members) {
    const crate = read(file).match(/^name\s*=\s*"([^"]+)"/m)?.[1];
    const source = dirname(file) + "/src/lib.rs";
    assert(crate && files.includes(source), file);
    const url = repo + "/blob/" + commit + "/" + source;
    programs.push({ project, crate, source, url });
    csv.push([lesson, framework, crate, url, project, checked, expected, pin, pinSource, changes.join(" + ") || "matched",
      evidence, jobUrl, testedCommit]);
  }
}
assert.equal(projects.length, 168);
assert.equal(new Set(projects.map(p => p.project)).size, projects.length);
assert.equal(new Set(programs.map(p => p.source)).size, crates.length);
assert.equal(programs.length, 178);
const changed = projects.filter(p => p.changes.length);
// These are repository-wide build inputs. A project scan cannot see them.
const output = scan(".github/workflows");
const workflows = ["anchor-v1.yml:223", "anchor.yml:223", "quasar.yml:296"];
const locations = output.match(/[\w-]+\.yml:\d+/g) ?? [];
const shared = { workflows, output, matched: locations.sort().join() === workflows.slice().sort().join() &&
  output.includes("· 6 files checked") && output.includes("CLI 4.3.2 pin · 3 locations") &&
  !/Partial|Additional matches omitted/.test(output) && output.match(/SIMD-\d+/g)?.join() === "SIMD-0685" };
const stats = {
  lessons: new Set(projects.map(p => dirname(p.project))).size, projects: projects.length, programs: programs.length,
  expected: projects.reduce((n, p) => n + p.expected, 0), checked: projects.reduce((n, p) => n + p.checked, 0),
  pins: projects.filter(p => p.pin).length, differences: changed.length, sharedWorkflowsMatched: shared.matched,
};
const rootDir = dirname(cli);
const modules = readdirSync(rootDir);
for (const dir of ["src", "vendor"]) {
  const path = join(rootDir, dir);
  if (existsSync(path)) modules.push(...readdirSync(path, { recursive: true }).map(f => dir + "/" + f));
}
const scanner = {};
for (const file of modules.sort()) {
  if (!file.endsWith(".mjs") || file.endsWith(".test.mjs")) continue;
  scanner[file] = createHash("sha256").update(readFileSync(join(rootDir, file))).digest("hex");
}
mkdirSync(out);
writeFileSync(join(out, "report.json"), JSON.stringify({ commit, command, scanner, stats, shared, projects, programs }, null, 2) + "\n");
writeFileSync(join(out, "programs.csv"), csv.map(row => row.map(v => '"' + String(v).replaceAll('"', '""') + '"').join(",")).join("\n") + "\n");
console.log(stats);
for (const p of changed.slice(0, 5)) console.error(p.project, p.changes.join(", "));
if (!shared.matched) console.error("Shared Agave downloads changed. Check .github/workflows in report.json.");
if (changed.length || !shared.matched) process.exitCode = 1;
