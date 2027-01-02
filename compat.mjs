// The first run reads local files only. Runtime claims require separate validator evidence.
import { execFileSync } from "node:child_process";
import { closeSync, constants, fstatSync, openSync, readFileSync, readSync, readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { inspectRust } from "./compat-rust.mjs";
import { inspectJS, sampleLabel } from "./compat-js.mjs";
import { compareCommands, comparisonLabels, installCell } from "./runtime-review.mjs";

const demoUrl = "https://github.com/0sumTX/draft-preview/actions/runs/52610443317";
const guide = "https://github.com/0sumTX/draft-preview/blob/v1.14.4/GUIDE.md#rehearse-a-solana-rule-change";
const check = "npx @0tx/cli preflight";
const demoHelp = "See the same upgrade on two CLIs · Recorded demo\n  " + check + " --demo";

function demo() {
  // Measured exit codes and byte identities from the public six-run job above.
  const ok = {code:0,bytes:"candidate installed"};
  const old = [ok,{code:1,bytes:"original installed"}], flag = [ok,ok], current = [ok,ok];
  const rows = [["4.4.2",old],["4.4.2 --no-auto-extend",flag],["4.5.2",current]]
    .map(([name,pair]) => name.padEnd(26) + installCell(pair[0]).padEnd(22) + installCell(pair[1]));
  const compare = (base,pair) => comparisonLabels[compareCommands(base[1],pair[1])];
  return [
    "Draft by 0tx · Recorded demo · Your project was not tested",
    "With ExtendProgram disabled, 4.4.2 left the old build in place.",
    "4.5.2 installed the upgrade.",
    "", "solana program deploy     ExtendProgram allowed  ExtendProgram disabled", ...rows,
    "", "What changed with ExtendProgram disabled?",
    "4.5.2 → 4.4.2   " + compare(current,old),
    "4.4.2 → 4.4.2   " + compare(old,old),
    "4.4.2 → 4.5.2   " + compare(old,current),
    "", "Six local runs · Agave 4.5.2 · Automatic resizing on",
    "Test program · 15,960 → 315,944 bytes · Draft checked the installed bytes.",
    "Cluster activation unchecked · Application behavior untested",
    "Ubuntu CI · " + demoUrl,
    "", "Check your release scripts from the project root", "  " + check,
  ].join("\n");
}

function header(fd) {
  const b = Buffer.alloc(64);
  if (readSync(fd,b) !== 64 || b.readUInt32LE(0) !== 0x464c457f || b[4] !== 2 || b[5] !== 1 ||
      ![247,263].includes(b.readUInt16LE(18))) return {label:"Unknown ELF header. Check the Solana build.", risk:true};
  const version = b.readUInt32LE(48);
  return {label:"sBPF v" + version + (version < 3 ? " · Rebuild with cargo build-sbf --arch v3 for Draft." : " · Header only."),risk:version < 3};
}

// Consume only known global options. Their values may contain private RPC URLs or keypair paths.
function skipOptions(args) {
  while (args.startsWith("-")) {
    const flag = args.match(/^(?:-v|--(?:verbose|no-address-labels|skip-preflight|skip-seed-phrase-validation|use-quic|use-udp|use-tpu-client))\s+/);
    if (flag) {
      args = args.slice(flag[0].length);
      continue;
    }
    const option = args.match(/^(?:-[ukC](?:=|\s+)?|--(?:url|keypair|config|commitment|output|ws)(?:=|\s+))/);
    if (!option) return "";
    const value = args.slice(option[0].length).match(/^(?:"[^"]+"|'[^']+'|\$\{\{[^}]+\}\}|[^\s"'#;&|]+)\s+/);
    if (!value) return "";
    args = args.slice(option[0].length + value[0].length);
  }
  return args;
}

function programCommand(line) {
  const cli = line.match(/^(?:-\s+)?(?:run:\s+["']?)?@?solana\s+/);
  if (!cli) return;
  const args = skipOptions(line.slice(cli[0].length));
  const program = args.match(/^program\s+/);
  if (!program) return;
  const command = skipOptions(args.slice(program[0].length));
  if (/^(?:extend|deploy)\s+(?:-h|--help)(?:\s|$)/.test(command)) return;
  return command.match(/^(extend|deploy)(?=\s|$|[;&|])/)?.[1];
}

function inspect(file, source, add, pins) {
  if (file.endsWith(".rs")) return inspectRust(file,source,add);
  if (/\.[cm]?[jt]sx?$/.test(file)) return inspectJS(file,source,add);
  const yaml = /\.ya?ml$/.test(file);
  const label = sampleLabel(file);
  const lines = source.split(/\r?\n/);
  for (let index=0;index<lines.length;index++) {
    let line = lines[index].trim();
    if (!line || line.startsWith("#")) continue;
    let start = index;
    // Simple folded YAML runs join adjacent lines at the same indentation.
    // Report the physical line containing the command, never the scalar marker.
    const folded = yaml && lines[index].match(/^( *(?:- +)?)run: +>[+-]?(?: +#.*)? *$/);
    if (folded) {
      const indent = lines[index+1]?.match(/^ +(?=\S)/)?.[0];
      if (!indent || indent.length <= folded[1].length) continue;
      start = ++index;
      while (index+1 < lines.length && lines[index+1].search(/[^ ]/) === indent.length) index++;
      line = lines.slice(start,index+1).map(s=>s.slice(indent.length)).join(" ").trim();
    } else {
      while (index+1 < lines.length && lines[index].endsWith("\\")) index++;
      if (index > start) line = lines.slice(start,index+1).join("\n").replace(/\\\n/g,"").trim();
    }
    const at = file + ":" + (start+1);
    const command = programCommand(line);
    if (command === "extend") add("deploy",at + " · solana program extend" + label,!!label);
    if (command === "deploy") add("commands",at + " · solana program deploy · Check the CLI version" + label,!!label);
    const pin = line.match(/^(?:export\s+)?(?:solana|agave)(?:[-_]cli)?[-_]version\s*[:=]\s*['"]?v?(\d{1,5}\.\d{1,5}\.\d{1,5})['"]?\s*(?:#.*)?$/i) ??
      line.match(/^(?:-\s+)?(?:run:\s+)?(?:agave|solana)-install\s+init\s+['"]?v?(\d{1,5}\.\d{1,5}\.\d{1,5})['"]?(?:\s|$)/) ??
      line.match(/^(?:-\s*)?(?:run:\s*)?(?:sh|curl)\s+.*release\.anza\.xyz\/v(\d{1,5}\.\d{1,5}\.\d{1,5})\/install\b/) ??
      line.match(/^(?:-\s*)?(?:run:\s*)?curl(?=\s)[^#;&|]*\s["']?https:\/\/github\.com\/anza-xyz\/agave\/releases\/download\/v(\d{1,5}\.\d{1,5}\.\d{1,5})\/solana-release-[\w-]+\.tar\.bz2["']?(?=\s|$|[;&|])/);
    if (pin) {
      if (!pins.has(pin[1])) pins.set(pin[1],[]);
      pins.get(pin[1]).push(at + label);
    }
  }
}

export function compat(args, { brief = false } = {}) {
  if (args.length === 1 && args[0] === "--demo") return demo();
  if (args.length === 1 && ["--help","-h"].includes(args[0])) return [
    "Draft by 0tx · Check a Solana release",
    "", "Find deploy commands, CLI versions, RPC limits, fixed rent rates, v0 builders and local builds.",
    "Run from a Git project with Node 20 or later. Your files stay local.",
    "  " + check, "", demoHelp,
    "", "To test an upgrade on a local validator, use runtime.",
    guide,
  ].join("\n");
  if (args.length) throw new Error(`Use ${check} to check your repo or ${check} --demo to see a recorded upgrade.`);
  const root = realpathSync(process.cwd());
  let files;
  try {
    files = execFileSync("git",["-c","core.fsmonitor=false","ls-files","--cached","--others","--exclude-standard","-z","--","."],
      {encoding:"utf8",stdio:["ignore","pipe","ignore"],maxBuffer:16*1024*1024}).split("\0")
      .filter(f=>/(?:^|\/)(?:Anchor\.toml|Makefile)$|\.(?:sh|bash|ya?ml|rs|[cm]?[jt]sx?)$/.test(f));
  } catch {
    throw new Error("Could not list project files. Check that Git is installed and run from your repo.\n\n" + demoHelp);
  }

  const builds = "target/deploy";
  const results = {deploy:[],commands:[],v0Readers:[],v1Readers:[],rent:[],v0Builders:[],builds:[],buildRisks:[],retries:[],assertions:[]};
  const pins = new Map();
  let skipped = 0, count = 0, total = 0;
  const gaps = [];
  function skip(file,reason) {
    skipped++;
    const path = /^[\w. /-]{1,180}$/.test(file) ? file : "[path omitted]";
    if (gaps.length < 8) gaps.push("  " + path + " · " + reason);
  }
  try {
    if (realpathSync(builds) === join(root,builds)) {
      for (const item of readdirSync(builds)) if (item.endsWith(".so")) files.push(builds+"/"+item);
    } else skip(builds,"linked path");
  } catch (err) {
    if (err.code !== "ENOENT") skip(builds,"could not list builds");
  }
  // LiteSVM checks inspect the test itself. Other sample code is only context.
  const reference = {rent:[],v0Readers:[],v1Readers:[],v0Builders:[],deploy:[],commands:[]};
  const v0Info = {count:0,first:"",block:false,tx:false};
  const add = (group,text,sample=false,definition=false,kind="") => {
    if (group === "v0Kind") {
      if (text === "block") v0Info.block = true;
      else if (text === "tx") v0Info.tx = true;
      return;
    }
    if (group === "v0Readers" && !sample && !definition) {
      v0Info.count++;
      if (!v0Info.first) v0Info.first = text.split(" · ")[0];
      if (kind === "block") v0Info.block = true;
      else if (kind === "tx") v0Info.tx = true;
    }
    const list = (sample || definition) && reference[group] ? reference[group] : results[group];
    if (list.length < 9) list.push(text);
  };
  // Keep samples from crowding out release code in the first eight results.
  files.sort();
  files.sort((a,b)=>Number(!!sampleLabel(a))-Number(!!sampleLabel(b)));
  for (const file of new Set(files)) {
    let fd;
    try {
      const path = join(root,file);
      if (count >= 3000 && !file.endsWith(".so")) { skip(file,"3,000 file limit"); continue; }
      if (/[\x00-\x1f\x7f]/.test(file)) { skip(file,"unsupported path"); continue; }
      if (realpathSync(path) !== path) { skip(file,"linked path"); continue; }
      fd = openSync(path,constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const info = fstatSync(fd);
      if (!info.isFile()) { skip(file,"not a regular file"); continue; }
      if (file.endsWith(".so")) {
        const {label,risk} = header(fd);
        add(risk ? "buildRisks" : "builds",file+" · "+label);
      } else {
        if (info.size > 512*1024) { skip(file,"exceeds 512 KiB"); continue; }
        if (total + info.size > 24*1024*1024) { skip(file,"24 MiB scan limit"); continue; }
        total += info.size;
        inspect(file,readFileSync(fd,"utf8"),add,pins);
      }
      count++;
    } catch (err) {
      skip(file,err instanceof SyntaxError ? "could not parse" : "could not check");
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }
  if (results.deploy.length) {
    results.deploy[0] += "\n  If ExtendProgram is disabled, this step can fail before the new build is installed.";
  }
  const failedPins = [], otherPins = [];
  for (const [version,locations] of pins) {
    const testedFailure = version === "4.4.2" || version === "4.3.2";
    const hint = testedFailure ? "In our local test with ExtendProgram disabled, the default deploy\n  left the original build in place." :
      version === "4.5.2" ? "Installed the demo upgrade under both rules." :
      "Untested version. Check the CLI in your release job.";
    const where = locations.length === 1 ? "" : " · " + locations.length + " locations";
    const also = locations.length > 1 ? "\n  Also " + locations.slice(1,3).join(", ") + (locations.length > 3 ? " …" : "") : "";
    (testedFailure ? failedPins : otherPins).push(locations[0] + " · CLI " + version + " pin" + where + "\n  " + hint + also);
  }
  const risks = ["deploy","rent","buildRisks","retries","assertions"].some(key => results[key].length);
  const rpcAdvisory = v0Info.count > 0;
  const context = results.v0Builders.length || results.v1Readers.length ||
    Object.values(reference).some(items=>items.length);
  const verdict = risks ? "REVIEW" : skipped || !count ? "INCOMPLETE" : "SCANNED";
  const title = brief ? "0tx · " + verdict : "Draft by 0tx · Local compatibility review";
  const scope = results.builds.length || results.buildRisks.length ? "Source and ELF headers" : "Source only";
  const output = [
    title + " · " + count + (count === 1 ? " file checked" : " files checked") + (skipped ? " · Partial · " + skipped + " skipped" : ""),
    brief ? scope + " · No builds, tests or uploads"
      : "Source and ELF headers only · No upgrade rehearsed · No live cluster check",
  ];
  function section(title,items,action,context=[]) {
    if (brief) context = [];
    if (!items.length && !context.length) return;
    if (items.length) {
      output.push("",title, ...items.slice(0,8).map(s=>"  " + s));
      if (action) output.push(action);
    }
    if (context.length && items.length < 8) {
      output.push("", "Reference only · " + title, ...context.slice(0,8-items.length).map(s=>"  " + s));
    }
    if (items.length + context.length > 8)
      output.push("  Additional matches omitted. Run from a narrower subdirectory.");
  }
  const versionCheck = "Run solana --version in your release job.";
  const growth = brief ? results.deploy : results.deploy.concat(failedPins,results.commands,otherPins);
  // Offline status as of the release review. Runtime rehearsals use their own observations.
  if (growth.length || results.rent.length || (!brief && (results.v0Readers.length || context)))
    output.push("Mainnet + devnet snapshot · Jan 1, 2027 PT");
  section("LiteSVM · Possible duplicate transaction",results.retries,
    "Two sends have matching signing expressions. is_err() could accept AlreadyProcessed before the program runs.\n" +
    "For a new attempt, call svm.expire_blockhash() before fetching the next blockhash and assert the intended error.");
  section("LiteSVM · Test accepts any error",results.assertions,
    "Replace the broad is_err() check with the specific error this test expects.");
  if (results.retries.length || results.assertions.length)
    output.push("Verify in the built Cargo workspace · npx @0tx/cli litesvm --strict");
  section((results.deploy.length ? "" : "Toolchain context · ") + "ExtendProgram removal · SIMD-0685 · ○ Not live",growth,
    brief ? versionCheck + " Check automatic resizing." :
      "\n" + versionCheck + " A version pin alone does not establish which CLI deploys.\nRehearse a larger build with and without ExtendProgram.\n" + guide,
    reference.deploy.concat(reference.commands));
  if (!brief) {
    section("v1 transactions · SIMD-0385 · ● Live",results.v0Readers,
      "If this reader needs v1, a v0 limit can cause RPC error -32015.\n" +
      "Test maxSupportedTransactionVersion: 1 with v0 and v1 responses. Verify your SDK decodes both.",reference.v0Readers);
  }
  section("Fixed rent estimates · SIMD-0437 · ◐ 3/5 steps live",results.rent,
    "Rent changes in stages. A fixed rate can overstate or understate the deposit.\n" +
    "Compare with getMinimumBalanceForRentExemption(dataLength) on your target cluster.");
  if (!brief) {
    section("Reference only · Rent values in definitions or samples" + (results.rent.length ? "" : " · SIMD-0437"),reference.rent);
    section("v0 transaction removal · SIMD-0741 · ○ Proposed",results.v0Builders,
      "The proposal would reject new v0 transactions. No activation date is set.\n" +
      "Test v1 with lookup table addresses inlined. Check size and account limits.\n" +
      "Keep historical v0 decoding.",reference.v0Builders);
    section("v2 transactions · SIMD-0759 · ○ In development",results.v1Readers,
      "Expect v2 transactions? Replay a v2 response before raising the limit.",reference.v1Readers);
  }
  section("Program headers · target/deploy",brief ? results.buildRisks : results.buildRisks.concat(results.builds));
  if (brief && rpcAdvisory) {
    const more = v0Info.count > 1 ? " (+" + (v0Info.count - 1) + " more)" : "";
    const checkHint = v0Info.block && v0Info.tx
      ? "Reads public blocks or external transactions? Test v1 responses."
      : v0Info.block
        ? "Reads public blocks? Test a v1 block."
        : "Reads external transactions? Test a v1 transaction.";
    output.push("", "RPC · v0 limit at " + v0Info.first + more + " · " + checkHint + " See preflight for details.");
  }
  if (skipped) {
    output.push("", "Skipped files", ...gaps);
    if (skipped > gaps.length) output.push("  " + (skipped-gaps.length) + " more. Run from a narrower subdirectory.");
  }
  if (!count) output.push("", "No supported files checked. Run from your Solana project root.",
    "Draft looks for scripts, configuration, JS/TS, Rust and target/deploy/*.so.");
  else if (!risks && skipped) output.push("", brief || context || rpcAdvisory || failedPins.length ? "Coverage is incomplete. Runtime compatibility remains untested."
    : "No matching risk patterns in the files checked. Coverage is incomplete.");
  else if (!risks && (brief || (!context && !rpcAdvisory && !pins.size))) {
    output.push("", brief
      ? (rpcAdvisory ? "Runtime compatibility remains untested." : "No action suggested from the files checked. Runtime compatibility remains untested.")
      : "No matching risk patterns found. Runtime compatibility remains untested.");
    if (!brief && !growth.length) output.push("Next · " + versionCheck + " Rehearse a larger upgrade.");
  }
  if (brief && (context || pins.size || results.commands.length || results.builds.length)) output.push("", "Reference details · " + check);
  if (!brief) output.push("", demoHelp);
  return output.join("\n");
}
