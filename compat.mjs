// The first run reads local files only. Runtime claims require separate validator evidence.
import { execFileSync } from "node:child_process";
import { closeSync, constants, fstatSync, openSync, readFileSync, readSync, readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { compareCommands, comparisonLabels, installCell } from "./runtime-review.mjs";

const demoUrl = "https://github.com/0sumTX/draft-preview/actions/runs/52610443317";
const guide = "https://github.com/0sumTX/draft-preview/blob/v1.14.0/GUIDE.md#rehearse-a-solana-rule-change";
const check = "npx 0tx preflight";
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

// Keep physical lines for diagnostics. Ignore comments and quoted examples, but
// preserve literal property names in JS options such as { "version": 0 }.
function inspectCode(file,source,add) {
  if (!/rent|lamports|transactionmessage|compileToV0Message|MessageV0|v0::Message|maxSupportedTransactionVersion/i.test(source)) return;
  const rust = file.endsWith(".rs");
  const ignored = /\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\\n])*`/g;
  const code = source.replace(ignored, token=>{
    if (token[0] === "/") return token.replace(/[^\n]/g," ");
    const key = token.slice(1,-1);
    return key === "version" || key === "maxSupportedTransactionVersion" ? key : '""';
  });
  // Count lines once per pattern, even when a call spans multiple lines.
  function find(pattern,report) {
    let offset = 0, line = 1;
    for (const match of code.matchAll(pattern)) {
      while (offset < match.index) if (code[offset++] === "\n") line++;
      report(file + ":" + line,match);
    }
  }

  if (!rust) {
    find(/(?:^|[{,])[ \t]*maxSupportedTransactionVersion\s*:\s*([01])[ \t]*(?=[,}]|$)/gm,(at,[,cap])=>{
      add(cap === "0" ? "v0Readers" : "v1Readers",at + " · RPC limit v" + cap + " (maxSupportedTransactionVersion)");
    });
  }

  // VersionedMessage::V0 also matches historical reads. Only flag builders.
  const builders = rust
    ? /\b(v0::Message|MessageV0)::try_compile\s*\(/g
    : /\b(createTransactionMessage)\s*\(\s*\{\s*version\s*:\s*0(?:\s+as\s+const)?\s*(?=[,}])|\.(compileToV0Message)\s*\(|\b(MessageV0\.compile)\s*\(/g;
  find(builders,(at,[,name,method,compile])=>{
    add("v0Builders",at + " · " + (rust ? name + "::try_compile" : name || method || compile));
  });

  // A fixed rate may be deliberate headroom. Never infer the target cluster's rate.
  find(/\b([a-z_]\w*)(?:\s*:\s*(?:u64|usize|number|bigint))?\s*=(?!=|>)\s*([^;,\r\n]+)/gi,(at,[,name,expression])=>{
    const unit = name.replace(/([a-z0-9])([A-Z])/g,"$1_$2").toLowerCase();
    if (!/(?:^|_)(?:rent|lamports)(?:_|$)/.test(unit)) return;
    let value = expression.trim();
    const rate = /(?:^|_)(?:rent|lamports)_per_byte(_year)?$/.exec(unit);
    if (!rate) {
      // The rent-exemption formula includes 128 bytes of account overhead.
      const factors = value.split("*").map(s=>s.trim());
      if (factors.length !== 2) return;
      const overhead = factors.findIndex(s=>/^\(\s*(?:128n?\s*\+[^()]+|[^()]+\+\s*128n?)\s*\)$/.test(s));
      if (overhead < 0) return;
      value = factors[1-overhead];
    }
    if (!rust) value = value.replace(/^BigInt\(\s*([\d_]+)\s*\)$/,"$1");
    const literal = /^(\d(?:_?\d){0,3})(?:n|_?u64|_?usize)?$/.exec(value);
    if (!literal) return;
    const amount = Number(literal[1].replaceAll("_",""));
    if (amount) add("rent",at + " · " + amount.toLocaleString("en-US") + " lamports per byte" + (rate?.[1] ? " per year" : ""));
  });
}

function inspect(file, source, add, pins) {
  if (/\.(?:[cm]?[jt]sx?|rs)$/.test(file)) return inspectCode(file,source,add);
  const yaml = /\.ya?ml$/.test(file);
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
    if (command === "extend") add("deploy",at + " · solana program extend");
    if (command === "deploy") add("commands",at + " · solana program deploy · Check the CLI version");
    const pin = line.match(/^(?:export\s+)?(?:solana|agave)(?:[-_]cli)?[-_]version\s*[:=]\s*['"]?v?(\d{1,5}\.\d{1,5}\.\d{1,5})['"]?\s*(?:#.*)?$/i) ??
      line.match(/^(?:-\s+)?(?:run:\s+)?(?:agave|solana)-install\s+init\s+['"]?v?(\d{1,5}\.\d{1,5}\.\d{1,5})['"]?(?:\s|$)/) ??
      line.match(/^(?:-\s*)?(?:run:\s*)?(?:sh|curl)\s+.*release\.anza\.xyz\/v(\d{1,5}\.\d{1,5}\.\d{1,5})\/install\b/);
    if (pin) {
      if (!pins.has(pin[1])) pins.set(pin[1],[]);
      pins.get(pin[1]).push(at);
    }
  }
}

export function compat(args) {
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
  const results = {deploy:[],commands:[],v0Readers:[],v1Readers:[],rent:[],v0Builders:[],builds:[],buildRisks:[]};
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
    if (group !== "commands" && group !== "builds") risks++;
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
        add(risk ? "buildRisks" : "builds",file+" · "+label);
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
    if (testedFailure) risks++;
  }
  const output = [
    "Draft by 0tx · Local compatibility review · " + count + (count === 1 ? " file checked" : " files checked") + (skipped ? " · Partial · " + skipped + " skipped" : ""),
    "Source and ELF headers only · No upgrade rehearsed · Cluster activation unchecked",
  ];
  function section(title,items,action) {
    if (!items.length) return;
    output.push("",title, ...items.slice(0,8).map(s=>"  " + s));
    if (items.length > 8) output.push("  Additional matches omitted. Run from a narrower subdirectory.");
    if (action) output.push(action);
  }
  const versionCheck = "Run solana --version in your release job.";
  const growth = failedPins.concat(results.deploy,results.commands,otherPins);
  section("Program upgrades · SIMD-0685",growth,
    "\n" + versionCheck + " Check automatic resizing.\nRehearse a larger build with and without ExtendProgram.\n" + guide);
  section("v1 transaction reads can fail today · SIMD-0385",results.v0Readers,
    "A v1 transaction can land while a v0 reader gets RPC error -32015.\n" +
    "Test maxSupportedTransactionVersion: 1 with both v0 and v1 responses.");
  section("Fixed rent estimates · SIMD-0437",results.rent,
    "Rent changes in stages. A fixed rate can overstate or understate the deposit.\n" +
    "Compare with getMinimumBalanceForRentExemption(dataLength) on your target cluster.");
  section("v0 transaction builders · Removal proposed · SIMD-0741",results.v0Builders,
    "The proposal would reject new v0 transactions. No activation date is set.\n" +
    "Test v1 with lookup table addresses inlined. Check size and account limits.\n" +
    "Keep historical v0 decoding.");
  section("v2 transactions · In development · SIMD-0759",results.v1Readers,
    "Expect v2 transactions? Replay a v2 response before raising the limit.");
  section("Program headers · target/deploy",results.buildRisks.concat(results.builds));
  if (!count) output.push("", "No supported files checked. Run from your Solana project root.",
    "Draft looks for scripts, configuration, JS/TS, Rust and target/deploy/*.so.");
  else if (!risks) {
    output.push("", "No matching risk patterns found. Runtime compatibility remains untested.");
    if (!growth.length) output.push("Next · " + versionCheck + " Rehearse a larger upgrade.");
  }
  output.push("", demoHelp);
  return output.join("\n");
}
