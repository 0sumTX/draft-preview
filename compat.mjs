// The first run reads local files only. Runtime claims require separate validator evidence.
import { execFileSync } from "node:child_process";
import { closeSync, constants, fstatSync, openSync, readFileSync, readSync, readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { compareCommands, comparisonLabels, installCell } from "./runtime-review.mjs";

const demoUrl = "https://github.com/0sumTX/draft-preview/actions/runs/52610443317";
const guide = "https://github.com/0sumTX/draft-preview/blob/v1.12.0/GUIDE.md#rehearse-a-solana-rule-change";

function demo() {
  // Measured exit codes and byte identities from the public six-run job above.
  const ok = {code:0,bytes:"candidate installed"};
  const old = [ok,{code:1,bytes:"original installed"}], flag = [ok,ok], current = [ok,ok];
  const rows = [["4.4.2",old],["4.4.2 --no-auto-extend",flag],["4.5.2",current]]
    .map(([name,pair]) => name.padEnd(26) + installCell(pair[0]).padEnd(15) + installCell(pair[1]));
  const compare = (base,pair) => comparisonLabels[compareCommands(base[1],pair[1])];
  return [
    "Draft · Recorded demo · Your project was not tested",
    "With ExtendProgram disabled, CLI 4.4.2 left the old build in place. CLI 4.5.2 installed the upgrade.",
    "", "solana program deploy     Allowed        Disabled", ...rows,
    "", "Change the CLI pin with ExtendProgram disabled",
    "4.5.2 → 4.4.2   " + compare(current,old),
    "4.4.2 → 4.4.2   " + compare(old,old),
    "4.4.2 → 4.5.2   " + compare(old,current),
    "", "Six local attempts · Agave 4.5.2 · Automatic resizing on · 15,960 → 315,944 bytes",
    "Cluster activation unchecked · Application behavior untested",
    "Ubuntu CI · " + demoUrl, "Next · Run compat in your Git checkout to check for the 4.4.2 pin.",
  ].join("\n");
}

function header(fd) {
  const b = Buffer.alloc(64);
  if (readSync(fd,b) !== 64 || b.readUInt32LE(0) !== 0x464c457f || b[4] !== 2 || b[5] !== 1 ||
      ![247,263].includes(b.readUInt16LE(18))) return {label:"Unknown Solana ELF header. Check your build.", risk:true};
  const version = b.readUInt32LE(48);
  return {label:"sBPF v" + version + (version < 3 ? " · Rebuild with cargo build-sbf --arch v3 for Draft." : " · Header only."),risk:version < 3};
}

function inspect(file, source, add, pins) {
  const js = /\.[cm]?[jt]sx?$/.test(file);
  let comment = false;
  for (const [index,raw] of source.split(/\r?\n/).entries()) {
    const line = raw.trim();
    const at = file + ":" + (index+1);
    if (js) {
      if (line.startsWith("/*")) comment = true;
      if (comment) {
        if (line.includes("*/")) comment = false;
        continue;
      }
      if (line.startsWith("//")) continue;
      const cap = line.match(/(?:^|[{,])\s*["']?maxSupportedTransactionVersion["']?\s*:\s*([01])\s*(?=[,}]|$)/);
      if (cap) add("readers",at + " · RPC ceiling v" + cap[1]);
      continue;
    }
    if (/^(?:-\s*)?(?:run:\s*)?solana\s+program\s+extend(?:\s|$)/.test(line)) {
      add("deploy",at + " · solana program extend");
    }
    const pin = line.match(/^(?:export\s+)?(?:solana_version|SOLANA_VERSION|AGAVE_VERSION|solana-version)\s*[:=]\s*['"]?v?(\d{1,5}\.\d{1,5}\.\d{1,5})['"]?\s*(?:#.*)?$/) ??
      line.match(/^(?:-\s*)?(?:run:\s*)?(?:sh|curl)\s+.*release\.anza\.xyz\/v(\d{1,5}\.\d{1,5}\.\d{1,5})\/install\b/);
    if (pin) {
      if (!pins.has(pin[1])) pins.set(pin[1],[]);
      pins.get(pin[1]).push(at);
    }
  }
}

export function compat(args) {
  if (args.length === 1 && args[0] === "--demo") return demo();
  if (args.length) throw new Error("Usage: compat [--demo]");
  const root = realpathSync(process.cwd());
  let files;
  try {
    files = execFileSync("git",["-c","core.fsmonitor=false","ls-files","--cached","--others","--exclude-standard","-z","--","."],
      {encoding:"utf8",stdio:["ignore","pipe","ignore"],maxBuffer:16*1024*1024}).split("\0")
      .filter(f=>/(?:^|\/)(?:Anchor\.toml|Makefile)$|\.(?:sh|bash|ya?ml|[cm]?[jt]sx?)$/.test(f));
  } catch {
    throw new Error("Could not list the Git checkout. Run from your repo or try compat --demo anywhere.");
  }

  const builds = "target/deploy";
  const results = {deploy:[],readers:[],builds:[]};
  const pins = new Map();
  let skipped = 0, count = 0, total = 0, risks = 0;
  try {
    if (realpathSync(builds) === join(root,builds)) {
      for (const item of readdirSync(builds)) if (item.endsWith(".so")) files.push(builds+"/"+item);
    } else skipped++;
  } catch (err) {
    if (err.code !== "ENOENT") skipped++;
  }
  const add = (group,text) => {
    if (results[group].length < 9) results[group].push(text);
    risks++;
  };
  for (const file of new Set(files.sort())) {
    let fd;
    try {
      const path = join(root,file);
      if ((count >= 3000 && !file.endsWith(".so")) || /[\x00-\x1f\x7f]/.test(file) || realpathSync(path) !== path) { skipped++; continue; }
      fd = openSync(path,constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const info = fstatSync(fd);
      if (!info.isFile()) { skipped++; continue; }
      if (file.endsWith(".so")) {
        const {label,risk} = header(fd);
        results.builds.push(file+" · "+label);
        if (risk) risks++;
      } else {
        if (info.size > 512*1024 || total + info.size > 24*1024*1024) { skipped++; continue; }
        total += info.size;
        inspect(file,readFileSync(fd,"utf8"),add,pins);
      }
      count++;
    } catch {
      skipped++;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }
  if (results.deploy.length) {
    results.deploy[0] += "\nIf ExtendProgram is disabled, this step can fail before the new build is installed.";
  }
  for (const [version,locations] of pins) {
    const hint = version === "4.4.2" || version === "4.3.2" ? "Can auto-extend on growth. Check the release job." :
      version === "4.5.2" ? "The demo installed under both rules. Your deployment is untested." :
      "Untested here. Confirm the version used to deploy.";
    const where = locations.length === 1 ? "" : " · " + locations.length + " locations";
    results.deploy.push(locations[0] + " · CLI " + version + " pin" + where + " · " + hint);
    if (locations.length > 1) results.deploy.push("Also " + locations.slice(1,3).join(", ") + (locations.length > 3 ? " …" : ""));
    if (version === "4.4.2" || version === "4.3.2") risks++;
  }
  const output = [
    "Draft · Local compatibility review · " + count + (count === 1 ? " file checked" : " files checked") + (skipped ? " · Partial · " + skipped + " skipped" : ""),
    "Source hints and ELF headers only · No commands rehearsed · Cluster activation unchecked",
  ];
  function section(title,items,action) {
    if (!items.length) return;
    output.push("",title, ...items.slice(0,8).map(s=>"  " + s));
    if (items.length > 8) output.push("  Additional matches omitted. Run from a narrower subdirectory.");
    if (action) output.push(action);
  }
  section("Program growth · SIMD-0685",results.deploy,
    "Check the actual release CLI and automatic resizing. Rehearse a larger build with and without ExtendProgram.\n" + guide);
  section("Transaction readers · SIMD-0759",results.readers,
    "If these calls read v2 transactions, replay a v2 response through the reader before changing the limit.");
  section("Program headers · target/deploy",results.builds);
  if (!count) output.push("", "No supported files checked. Run from a Solana project root with scripts or target/deploy/*.so.");
  else if (!risks) output.push("", "No matching risk patterns in the files checked. Runtime compatibility remains untested.");
  output.push("", "Try the recorded CLI comparison with compat --demo.");
  return output.join("\n");
}
