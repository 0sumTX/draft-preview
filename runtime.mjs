// Offline Loader v3 growth rehearsal. Neither public RPC nor a proposal date selects the local rules.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomInt } from "node:crypto";
import { once } from "node:events";
import { appendFileSync, closeSync, constants, fstatSync, mkdtempSync, openSync, readSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { checkBinaryHash } from "./lib.mjs";
import { runtimeReview, validDiagnostic, validNames } from "./runtime-review.mjs";
import { fundingArgs, parseBalance } from "./runtime-balance.mjs";
import { DRAFT_REPORT_SCHEMA } from "./report.mjs";
import { readWorkspaceFile } from "./program.mjs";

const removal = "646WmqJeuJ8HTPyt7dZ6nVsYPGm2ZtF7gC6K9WWdFtMY"; // SIMD-0685
const resize = "EhisBfVtGvEA8bVCVN5VMaYEaX6iTfoUrmcDi8LY7Kxy"; // SIMD-0433
const loader = "BPFLoaderUpgradeab1e11111111111111111111111";
const genesis = {
  devnet: "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG",
  "mainnet-beta": "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d",
};

async function rpc(url, method, params = []) {
  const res = await fetch(url, {method:"POST", redirect:"error", signal:AbortSignal.timeout(5000),
    headers:{"content-type":"application/json"}, body:JSON.stringify({jsonrpc:"2.0",id:1,method,params})});
  const data = await res.json();
  assert(res.ok && data.id === 1 && !data.error, "Could not read " + method);
  return data.result;
}

export function gate(account, slot) {
  if (!Number.isSafeInteger(slot) || slot < 0 || account?.data?.[1] !== "base64") return "unknown";
  const raw = account.data[0];
  if (account.owner === "11111111111111111111111111111111" && raw === "") return "off";
  if (account.owner !== "Feature111111111111111111111111111111111111" || typeof raw !== "string") return "unknown";
  const bytes = Buffer.from(raw, "base64");
  if (bytes.length !== 9 || bytes.toString("base64") !== raw) return "unknown";
  if (bytes[0] === 0) return "off";
  return bytes[0] === 1 && bytes.readBigUInt64LE(1) <= BigInt(slot) ? "on" : "unknown";
}

async function gates(url, read, commitment) {
  const {context:{slot,apiVersion},value} = await read(url, "getMultipleAccounts",
    [[removal,resize], {encoding:"base64",commitment}]);
  assert(Number.isSafeInteger(slot) && slot >= 0 && Array.isArray(value) && value.length === 2,
    "Missing feature observations.");
  const resizing = gate(value[1],slot);
  // A fresh validator omits the account for an explicitly deactivated feature.
  const state = commitment === "confirmed" && value[0] === null ? "off" : gate(value[0],slot);
  return {state,resize:resizing,slot,version:apiVersion};
}

export async function targetGate(cluster, read = rpc) {
  assert(Object.hasOwn(genesis,cluster), "Choose cluster devnet or mainnet-beta.");
  const url = "https://api." + cluster + ".solana.com";
  try {
    assert(await read(url,"getGenesisHash") === genesis[cluster]);
    const {state,resize,slot} = await gates(url,read,"finalized");
    return {cluster,state,resize,slot};
  } catch {
    return {cluster,state:"unknown"};
  }
}

export function result({pair,base,workflows,target,version,from,to,before,after,extensions = [],balanceLamports,failOnRegression}) {
  const state = target?.state;
  const runtime = {target,before,after,version,balanceLamports,...(workflows ? {workflows} : {pair,base,extensions})};
  if (failOnRegression) runtime.failOnRegression = true;
  const {status,missing,headline,body,details,rows,comparisons} = runtimeReview(runtime);
  if (comparisons.length) runtime.comparisons = comparisons;
  const rollout = target ? target.cluster + " · removal " +
    ({on:"active",off:"inactive",unknown:"unknown"}[state]) +
    (target.resize ? " · resizing " + target.resize : "") +
    (target.slot != null ? " at finalized slot " + target.slot : "") : "Offline · activation unchecked";
  const summary = "SIMD-0685 · " + rollout + ". " +
    (workflows ? headline : rows.map(([label,off,on]) => label + " · off " + off + ", on " + on).join(". ")) + ".";
  const scope = "Local Agave " + version + " · SIMD-0685 · " + before + " → " + after + " bytes";
  const note = extensions.length ? extensions.join(" and ") +
    " used ExtendProgram with removal off."
    : missing ? "Check the command and confirm it installs the candidate at the supplied ID."
    : "Checks the upgrade command and exact installed bytes only.";
  const report = {schema:DRAFT_REPORT_SCHEMA,suite:"SIMD-0685",runtime,status,headline,summary:status === "passed" ? summary+" "+note : summary,
    scope:scope+" · "+from.slice(0,12)+" → "+to.slice(0,12),binary_sha256:to,
    limitations:["Isolated local rule change. App behavior, governance and other cluster settings are untested."],
    findings:status === "passed" ? [] : [{severity:status === "failed" ? "error" : "warn",title:headline,detail:note}]};
  const markdown = ["## Draft · " + headline,"",body,"","<details><summary>Command exits and installed bytes</summary>","",details,"",scope,
    "", "SHA-256 · " + from.slice(0,12) + " → " + to.slice(0,12), "", note,report.limitations[0],"","</details>"].join("\n");
  // A public RPC outage alone cannot block a release or verify the rollout.
  return {report,markdown,exit:status === "failed" ? 1 : missing ? 2 : 0};
}

// Positive evidence only. Some clients refuse a disabled step before submitting anything.
async function observedExtension(url, program) {
  const history = await rpc(url,"getSignaturesForAddress",[program,{commitment:"confirmed",limit:4}]);
  for (const tx of history) {
    if (tx.err !== null) continue;
    const data = await rpc(url,"getTransaction",[tx.signature,
      {commitment:"confirmed",encoding:"jsonParsed",maxSupportedTransactionVersion:1}]);
    if (data?.meta?.err === null && data.transaction.message.instructions.some(ix =>
      ix.programId === loader && ix.parsed?.type === "extendProgram" && ix.parsed.info?.programAccount === program)) return true;
  }
  return false;
}

export async function installed(url, program, old, next, read = rpc) {
  const account = async (id,encoding) => (await read(url, "getAccountInfo",
    [id,{commitment:"confirmed",encoding}])).value;
  try {
    const executable = await account(program,"jsonParsed");
    const address = executable?.data?.parsed?.info?.programData;
    if (executable?.executable !== true || executable.owner !== loader || typeof address !== "string" || !address) return "bytes unknown";
    const pd = await account(address,"base64");
    if (pd?.owner !== loader || pd.data?.[1] !== "base64" || typeof pd.data[0] !== "string") return "bytes unknown";
    const data = Buffer.from(pd.data[0],"base64");
    if (data.length < 45 || data.readUInt32LE(0) !== 3 || data.toString("base64") !== pd.data[0]) return "bytes unknown";
    const bytes = data.subarray(45);
    if (bytes.equals(next)) return "candidate installed";
    return bytes.equals(old) ? "original installed" : "other bytes";
  } catch {
    return "bytes unknown";
  }
}

// The command may report a known refusal. Never forward arbitrary log text or read a link or pipe.
export function readDiagnostic(path) {
  let fd;
  try {
    fd = openSync(path,constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 512) return;
    const raw = Buffer.alloc(stat.size);
    if (readSync(fd,raw) !== raw.length) return;
    const value = JSON.parse(raw.toString());
    if (validDiagnostic(value)) return value;
  } catch {
    // Missing or malformed explanations cannot change the measured result.
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

async function runOnce({home, old, next, program, wallet, authority, env, balanceLamports}, command, enabled) {
  const dir = mkdtempSync(join(home,"run-"));
  const port = randomInt(12000,29000);
  const url = "http://127.0.0.1:" + port;
  const so = join(dir,"candidate.so");
  writeFileSync(so,next);
  const validator = spawn("solana-test-validator",["--quiet","--bind-address","127.0.0.1","--url","localhost",
    "--ledger","ledger","--warp-slot","64","--rpc-port",String(port),"--faucet-port",String(port+2),"--gossip-port",String(port+3),
    ...fundingArgs(dir,authority,balanceLamports),"--upgradeable-program",program,join(home,"old.so"),authority,
    ...(enabled ? [] : ["--deactivate-feature",removal])],{cwd:dir,env,stdio:"ignore"});
  let stopped = false;
  const done = once(validator,"close").catch(() => {}).then(() => { stopped = true; });
  try {
    const until = Date.now() + 30000;
    // The loader rejects changes in the genesis deployment slot, even after RPC reports healthy.
    while (!(await rpc(url,"getSlot",[{commitment:"finalized"}]).catch(() => 0) > 0)) {
      assert(!stopped && Date.now() < until,"Local Agave did not start. Check solana-test-validator and ports.");
      await sleep(150);
    }
    const {state,resize,version} = await gates(url,rpc,"confirmed");
    assert(resize === "on", "Cannot confirm automatic resizing (SIMD-0433).");
    assert(state === (enabled ? "on" : "off") && typeof version === "string" && /^\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(version),
      "Could not confirm SIMD-0685. Use Agave 4.5.2.");
    const balance = async () => (await rpc(url,"getBalance",[authority,{commitment:"confirmed"}])).value;
    const start = await balance();
    assert(!stopped && (balanceLamports === undefined ? start > 0 : start === balanceLamports) &&
      await installed(url,program,old,next) === "original installed", "Local ledger does not match the test fixture.");
    // CLI tools can print temporary signer recovery material. Keep stdout and stderr private.
    const diagnosticPath = join(dir,"diagnostic.json");
    const child = spawn("bash",["-euo","pipefail","-c",command],{stdio:"ignore",detached:true,
      env:{...env,HOME:dir,ANCHOR_WALLET:wallet,DRAFT_PROGRAM_ID:program,DRAFT_SO_PATH:so,
        DRAFT_DIAGNOSTIC_PATH:diagnosticPath,DRAFT_RPC_URL:url,SOLANA_RPC_URL:url,ANCHOR_PROVIDER_URL:url}});
    const timer = setTimeout(() => {
      try { process.kill(-child.pid,"SIGKILL"); } catch { /* Already exited. */ }
    },120000);
    const [code] = await once(child,"close").finally(() => clearTimeout(timer));
    // A later check can fail even if the upgrade landed on this ledger.
    const bytes = stopped ? "bytes unknown" : await installed(url,program,old,next);
    const extended = !enabled && !stopped && await observedExtension(url,program).catch(() => false);
    const run = {version,code,bytes,extended};
    if (code && code !== 126 && code !== 127) run.diagnostic = readDiagnostic(diagnosticPath);
    if (!stopped && balanceLamports !== undefined) {
      const end = await balance().catch(() => null);
      if (Number.isSafeInteger(end) && end >= 0) run.endLamports = end;
    }
    return run;
  } finally {
    if (!stopped) {
      validator.kill("SIGTERM");
      const timer = setTimeout(() => validator.kill("SIGKILL"),2000);
      await done;
      clearTimeout(timer);
    }
    rmSync(dir,{recursive:true,force:true});
  }
}

export function parseRuntimeArgs(args) {
  const {tokens,positionals} = parseArgs({args,allowPositionals:true,tokens:true,
    options:{workflow:{type:"string"},test:{type:"string"},base:{type:"string"},cluster:{type:"string"},"balance-sol":{type:"string"},"fail-on-regression":{type:"boolean"}}});
  const workflows = [];
  const options = {};
  let current;
  for (const {kind,name,value} of tokens) {
    if (kind !== "option") continue;
    if (name === "workflow") {
      current = {name:value};
      workflows.push(current);
      continue;
    }
    const command = name === "test" || name === "base";
    if (command && !current) {
      current = {};
      workflows.push(current);
    }
    const dest = command ? current : options;
    assert(!Object.hasOwn(dest,name) && (value === undefined || value.trim()), "Supply --" + name + " once" + (command ? " per workflow." : "."));
    dest[name] = value ?? true;
  }
  assert(positionals.length === 2 && workflows.length && workflows.every(w => w.test),
    'Usage: runtime <old.so> <larger.so> [--workflow <name>] --test "<command>" [--base "<command>"] [--fail-on-regression] [--balance-sol <amount>] [--cluster devnet|mainnet-beta]');
  assert((workflows.length === 1 && workflows[0].name === undefined) || validNames(workflows),
    "Use up to eight unique workflow names. Start with a letter or digit and use up to 48 letters, digits, single spaces, hyphens, underscores or dots between digits.");
  const amount = options["balance-sol"];
  const failOnRegression = options["fail-on-regression"];
  assert(!failOnRegression || workflows.every(w => w.base), "--fail-on-regression requires --base for every workflow.");
  return {positionals,workflows,cluster:options.cluster,failOnRegression,balanceLamports:amount === undefined ? undefined : parseBalance(amount)};
}

export async function runtime(args) {
  const {positionals,workflows,cluster,balanceLamports,failOnRegression} = parseRuntimeArgs(args);
  const [old,next] = positionals.map(path => readWorkspaceFile(process.cwd(),path,
    {label:"program",maxBytes:10*1024*1024-45,encoding:null}).raw);
  assert(old.length && next.length > old.length,"Choose a larger second build to exercise program growth.");
  const {DRAFT_REPORT_PATH,DRAFT_SO_SHA256,GITHUB_STEP_SUMMARY,GITHUB_WORKSPACE} = process.env;
  const to = checkBinaryHash(next,DRAFT_SO_SHA256);
  if (DRAFT_SO_SHA256) assert(DRAFT_REPORT_PATH,"Set report-path so Draft can distinguish advisories from passes.");
  if (DRAFT_REPORT_PATH) {
    const root = realpathSync(GITHUB_WORKSPACE || process.cwd()) + sep;
    assert((realpathSync(dirname(DRAFT_REPORT_PATH)) + sep).startsWith(root),"Report must stay inside the workspace.");
  }
  const program = process.env.DRAFT_PROGRAM_ID || "5XL4J8eCmWABLzxTuqbcRN8iTsurZh7f4uu4sQ3cJnop";
  assert(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(program),"Invalid DRAFT_PROGRAM_ID.");
  const target = cluster === undefined ? null : await targetGate(cluster);
  const home = mkdtempSync(join(tmpdir(),"draft-runtime-"));
  try {
    const env = {PATH:process.env.PATH,HOME:home};
    const wallet = join(home,"local.json");
    execFileSync("solana-keygen",["new","--silent","--no-bip39-passphrase","--outfile",wallet],{env,stdio:"ignore"});
    const authority = execFileSync("solana-keygen",["pubkey",wallet],{env,encoding:"utf8"}).trim();
    writeFileSync(join(home,"old.so"),old);
    let version;
    const measured = [];
    for (const {name,test,base} of workflows) {
      const extensions = [];
      async function measure(label,command) {
        const outcomes = [];
        for (const enabled of [false,true]) {
          const run = await runOnce({home,old,next,program,wallet,authority,env,balanceLamports},command,enabled);
          version ??= run.version;
          assert(run.version === version,"Validator version changed between runs.");
          if (run.extended) extensions.push(label);
          outcomes.push(run);
        }
        return outcomes;
      }
      const reference = base && await measure("Reference",base);
      const pair = await measure("Candidate",test);
      measured.push({name,base:reference,pair,extensions});
    }
    const checks = measured[0].name === undefined ? measured[0] : {workflows:measured};
    const {report,markdown,exit} = result({...checks,target,version,balanceLamports,failOnRegression,
      from:checkBinaryHash(old),to,before:old.length,after:next.length});
    console.log(markdown);
    if (DRAFT_REPORT_PATH) {
      writeFileSync(DRAFT_REPORT_PATH, JSON.stringify(report),{flag:"wx"});
    } else if (GITHUB_STEP_SUMMARY) appendFileSync(GITHUB_STEP_SUMMARY,markdown+"\n");
    return exit;
  } finally {
    rmSync(home,{recursive:true,force:true});
  }
}
