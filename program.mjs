import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";

export function readWorkspaceFile(workDir, input, { maxBytes, label, encoding = "utf8" }) {
  const target = resolve(workDir, input);
  assert(existsSync(target), `${label} file not found at ${input}`);
  const file = realpathSync(target);
  const workspace = realpathSync(process.env.GITHUB_WORKSPACE?.trim() || workDir);
  assert(file.startsWith(workspace + sep), `${label} must resolve inside the workspace`);
  const stat = statSync(file);
  assert(stat.isFile() && stat.size <= maxBytes, `${label} must be a file up to ${Math.round(maxBytes / 1024)} KiB`);
  return { raw: readFileSync(file, encoding), stat };
}

function findProgram(root, env) {
  const programs = join(root, "programs");
  const dirs = existsSync(join(root, "Cargo.toml")) ? [root] : [
    join(root, "program"), join(root, "anchor"),
    ...(existsSync(programs) ? readdirSync(programs).map(name => join(programs, name)) : []),
  ];
  const matches = new Map();
  for (const dir of dirs) {
    const manifest = join(dir, "Cargo.toml");
    if (!existsSync(manifest) || !realpathSync(manifest).startsWith(root + sep)) continue;
    const metadata = execFileSync("cargo", ["metadata", "--offline", "--format-version", "1", "--no-deps", "--manifest-path", manifest],
      { cwd: root, env, encoding: "utf8", maxBuffer: 8 * 1024 * 1024 });
    for (const pkg of JSON.parse(metadata).packages) {
      if (!pkg.manifest_path.startsWith(root + sep)) continue;
      const lib = pkg.targets.find(target => target.crate_types.includes("cdylib"));
      if (!lib || !pkg.dependencies.some(dep => /^(anchor-lang|solana(?:-|$)|pinocchio(?:-|$))/.test(dep.name))) continue;
      matches.set(pkg.manifest_path, { manifest: pkg.manifest_path, lib, anchor: pkg.dependencies.some(dep => dep.name === "anchor-lang") });
    }
  }
  assert(matches.size, "No Solana program found. Set working-directory to the program crate or provide build-cmd and so-path.");
  assert(matches.size === 1, "Found multiple Solana programs. Set working-directory to one program crate.");
  return matches.values().next().value;
}

export function buildProgram(workDir, env) {
  const root = realpathSync(workDir);
  const { manifest, lib, anchor } = findProgram(root, env);
  const out = join(root, "target", "deploy");
  const source = realpathSync(lib.src_path);
  assert(source.startsWith(root + sep), "Program source must be inside the working directory");
  const original = readFileSync(source, "utf8");
  const declaration = /^(\s*(?:[\w:]+::)?declare_id!\s*\(\s*")([1-9A-HJ-NP-Za-km-z]{32,44})("\s*\)\s*;)/gm;
  const ids = [...original.matchAll(declaration)];
  assert(ids.length <= 1 && (!anchor || ids.length === 1), "Expected one literal declare_id! in the program library. Provide build-cmd and so-path for a custom ID.");
  const id = env.DRAFT_PROGRAM_ID;
  const replaceId = id && ids.length && ids[0][2] !== id;
  try {
    if (replaceId) writeFileSync(source, original.replace(declaration, (_, prefix, old, suffix) => prefix + id + suffix));
    execFileSync("cargo", ["build-sbf", "--manifest-path", manifest, "--sbf-out-dir", out, "--tools-version", "v1.56", "--arch", "v3"],
      { cwd: root, env, stdio: "inherit" });
  } finally {
    if (replaceId) writeFileSync(source, original);
  }
  const file = join(out, lib.name + ".so");
  assert(existsSync(file) && statSync(file).size, "cargo build-sbf did not produce " + lib.name + ".so");
  return file;
}

export function automaticCap(workDir, env) {
  // Include an ID in the sizing build so option_env!("DRAFT_PROGRAM_ID") compiles the same code path.
  const bytes = statSync(buildProgram(workDir, { ...env, DRAFT_PROGRAM_ID: "5XL4J8eCmWABLzxTuqbcRN8iTsurZh7f4uu4sQ3cJnop" })).size;
  const cap = [196608, 524288, 2097152].find(size => size >= bytes);
  assert(cap, "Compiled program exceeds the 2 MiB Draft limit");
  console.log("Draft measured " + bytes + " bytes. Reserving a " + cap + "-byte cap.");
  return cap;
}
