import { isDeepStrictEqual } from "node:util";

// Rebuild the review from bounded observations. Report text and shell commands never supply Markdown.
export function validNames(workflows) {
  return Array.isArray(workflows) && workflows.length >= 1 && workflows.length <= 8 &&
    workflows.every(w => typeof w?.name === "string" && /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,47}$/.test(w.name) && !/(?<!\d)\.|\.(?!\d)/.test(w.name) &&
      w.name === w.name.trim() && !w.name.includes("  ")) &&
    new Set(workflows.map(w => w.name.toLowerCase())).size === workflows.length;
}

export function validDiagnostic(d) {
  if (!d || typeof d !== "object" || !Object.hasOwn(d,"reason")) return false;
  if (d.reason === "no_funds" && Object.hasOwn(d,"requiredLamports")) {
    return Object.keys(d).length === 2 && Number.isSafeInteger(d.requiredLamports) && d.requiredLamports > 0;
  }
  return Object.keys(d).length === 1 && ["no_funds","extend_rejected","unsupported_sbpf"].includes(d.reason);
}

function validPair(runs, limited, version, extended) {
  return Array.isArray(runs) && runs.length === 2 && runs.every((run,i) => run &&
    (run.version === undefined || version === undefined || run.version === version) &&
    (run.extended === undefined || run.extended === (i === 0 && extended)) &&
    (run.code === null || (Number.isInteger(run.code) && run.code >= 0 && run.code <= 255)) &&
    ["candidate installed","original installed","other bytes","bytes unknown"].includes(run.bytes) &&
    (run.diagnostic === undefined || (verdict(run) === "failed" && validDiagnostic(run.diagnostic))) &&
    (run.endLamports === undefined || (limited && Number.isSafeInteger(run.endLamports) && run.endLamports >= 0)));
}

function verdict({code,bytes}) {
  if (code === 126 || code === 127 || code === null) return "unverified";
  if (code !== 0) return "failed";
  return bytes === "candidate installed" ? "installed" : "unverified";
}

// Compare the same local rule across commands. A nonzero exit can follow a successful install.
export const comparisonLabels = {regression:"New regression",existing:"Existing failure",fixed:"Fixed",inconclusive:"Comparison incomplete",unchanged:"Unchanged"};

export function compareCommands(reference, proposed) {
  const from = verdict(reference), to = verdict(proposed);
  if (from === "unverified" || to === "unverified") return "inconclusive";
  if (from === "installed") return to === "installed" ? "unchanged" : "regression";
  if (to === "installed") return "fixed";
  if (reference.bytes === "candidate installed" && proposed.bytes === "original installed") return "regression";
  return "existing";
}

function sol(lamports) {
  return String(lamports).padStart(10,"0").replace(/(\d{9})$/, ".$1").replace(/\.?0+$/, "") + " SOL";
}

export function installCell(run, limited) {
  const result = verdict(run);
  const state = run.bytes === "candidate installed" ? "new build installed" :
    run.bytes === "original installed" ? "original remains" : run.bytes;
  const label = result === "installed" ? "✅ Installed" :
    (result === "failed" ? "❌ Failed" : "⚠️ Unconfirmed") + " · " + state;
  if (!limited) return label;
  return label + (run.endLamports === undefined ? " · balance unknown" : " · " + sol(run.endLamports) + " left");
}

function clientNote(d) {
  if (!d) return "";
  if (d.reason === "no_funds") return "insufficient funds" + (d.requiredLamports ? " · required " + sol(d.requiredLamports) : "");
  if (d.reason === "extend_rejected") return "the `ExtendProgram` request was rejected";
  return "an unsupported sBPF version";
}

function assess({pair,base,extensions=[]}, target, unmatched, limited, version) {
  if (!Array.isArray(extensions) || extensions.length > 2 || new Set(extensions).size !== extensions.length ||
      !extensions.every(name => name === "Candidate" || (base && name === "Reference")) ||
      !validPair(pair,limited,version,extensions.includes("Candidate")) ||
      (base != null && !validPair(base,limited,version,extensions.includes("Reference")))) return null;
  const outcomes = pair.map(verdict);
  const active = target && !unmatched && outcomes[target.state === "on" ? 1 : 0];
  const bothFailed = outcomes.every(x => x === "failed");
  const missing = outcomes.includes("unverified") || !!base?.some(run => verdict(run) === "unverified");
  const status = bothFailed || active === "failed" ? "failed" : missing || unmatched ? "incomplete" :
    outcomes.includes("failed") ? "changed" : "passed";
  const improved = base && verdict(base[0]) === "installed" && verdict(base[1]) === "failed" &&
    base[1].bytes === "original installed";
  const failed = pair.filter(run => verdict(run) === "failed");
  let next;
  if (failed.some(run => run.bytes === "candidate installed")) next = "The new build landed despite a command failure. Check the steps after installation before retrying.";
  else if (missing) next = "Check the command, program ID and installed bytes before relying on this result.";
  else if (unmatched && !bothFailed) next = target.resize === "off"
    ? "Neither local rule matches this cluster. Testing with automatic resizing disabled requires a separate setup."
    : "Recheck cluster activation before deciding which result applies.";
  else if (status === "passed" && improved) {
    next = (extensions.includes("Reference") ? "The reference used `ExtendProgram` when allowed. " : "") +
      "With `ExtendProgram` disabled, the reference failed to replace the original build.";
  } else if (failed.some(run => run.diagnostic?.reason === "no_funds")) {
    next = "Check the upfront balance required for rent and fees.";
  } else if (failed.some(run => run.diagnostic?.reason === "unsupported_sbpf")) {
    next = "Check the build's sBPF version against the local validator rules.";
  } else if (outcomes[1] === "failed" && outcomes[0] === "installed" &&
      (extensions.includes("Candidate") || pair[1].diagnostic?.reason === "extend_rejected")) {
    next = (extensions.includes("Candidate") ? "The proposed command used `ExtendProgram` when allowed. " : "") +
      "Try a direct `Upgrade` locally under both rules.";
  } else if (status !== "passed") next = "Inspect the failed command before retrying. The exit code alone does not explain the failure.";
  return {status,missing,next,bothFailed,disabled:outcomes[1]==="failed",steps:status==="passed" && improved && extensions.includes("Reference")};
}

export function runtimeReview(raw) {
  const {target,before,after,version,balanceLamports,workflows,failOnRegression = false} = raw;
  const named = workflows !== undefined;
  const limited = balanceLamports !== undefined;
  if (!named && raw.name !== undefined) return null;
  if (named && (!validNames(workflows) || raw.pair !== undefined || raw.base !== undefined || raw.extensions !== undefined)) return null;
  if ((limited && (!Number.isSafeInteger(balanceLamports) || balanceLamports < 1)) ||
      (version !== undefined && (typeof version !== "string" || !/^\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(version))) ||
      ![before,after].every(Number.isSafeInteger) || before < 1 || after <= before) return null;
  const state = target?.state;
  // Earlier reports only returned a known removal state after confirming resizing.
  const resize = target?.resize === undefined ? (state === "unknown" ? "unknown" : "on") : target.resize;
  if (target != null && (!["devnet","mainnet-beta"].includes(target.cluster) ||
      ![state,resize].every(x => ["off","on","unknown"].includes(x)) ||
      ((state !== "unknown" || resize !== "unknown" || target.slot != null) &&
        !(Number.isSafeInteger(target.slot) && target.slot >= 0)))) return null;
  const unmatched = target && (resize !== "on" || state === "unknown");
  const groups = named ? workflows : [raw];
  const reviews = groups.map(w => assess(w,target,unmatched,limited,version));
  if (reviews.includes(null)) return null;
  if (typeof failOnRegression !== "boolean" || (failOnRegression && groups.some(g => !g.base))) return null;
  const comparisons = groups.filter(g => g.base).map(({name,base,pair}) => ({
    workflow:named ? name : null, allowed:compareCommands(base[0],pair[0]), disabled:compareCommands(base[1],pair[1]),
  }));
  if (raw.comparisons !== undefined && !isDeepStrictEqual(raw.comparisons,comparisons)) return null;
  const changes = comparisons.flatMap(c => ["allowed","disabled"].filter(rule => c[rule] !== "unchanged")
    .map(rule => ({kind:c[rule], text:comparisonLabels[c[rule]] + (c.workflow ? " · " + c.workflow : "") + " · ExtendProgram " + rule})));
  const regression = changes.find(c => c.kind === "regression");
  const blocked = failOnRegression && !!regression;
  const observed = ["failed","incomplete","changed","passed"].find(s => reviews.some(r => r.status === s));
  const status = blocked ? "failed" : observed;
  const missing = reviews.some(r => r.missing);
  const primary = reviews.find(r => r.status === observed);
  const affected = groups.filter((_,i) => reviews[i].status === observed);
  const subject = !named ? "Command" : affected.length === 1 ?
    affected[0].name + (affected[0].base ? " · Proposed upgrade" : "") :
    affected.length + (affected.some(w => w.base) ? " proposed workflows" : " workflows");
  let headline = {
    passed: named ? "✅ " + subject + " installed the larger build under both rules" : "✅ Proposed upgrade installed as expected with ExtendProgram disabled",
    changed: "Advisory · " + subject + " failed " + (affected.length === 1 ?
      "with ExtendProgram " + (primary.disabled ? "disabled" : "allowed") : "under one local rule each"),
    failed: affected.length > 1 ? subject + " failed local upgrade checks" : primary.bothFailed ?
      (named ? subject : "Upgrade command") + " failed under both rules" : subject + " failed under the observed " + target?.cluster + " rule",
    incomplete: "Upgrade comparison incomplete" + (named ? " · " + subject : ""),
  }[observed];
  if (blocked) headline = regression.text + " · Blocked by the --fail-on-regression policy";
  else if (regression && observed === "changed") headline = "Advisory · " + regression.text;
  else if (regression) headline = "New regression · " + headline;
  else if (observed === "passed" && changes.some(c => c.kind === "fixed")) headline = "Fixed · " + headline;
  else if (observed !== "incomplete" && affected.every(g => comparisons.some(c =>
    c.workflow === (g.name ?? null) && (c.disabled === "existing" || c.allowed === "existing")))) {
    headline = "Existing failure · " + headline;
  }
  const label = {on:"active",off:"inactive",unknown:"unknown"};
  const rollout = !target ? "Activation unchecked" : state === "unknown" && resize === "unknown" ? target.cluster + " activation unknown" :
    target.cluster + " · SIMD-0433 automatic resizing " + label[resize] + " · SIMD-0685 removal " +
    label[state] + " at finalized slot " + target.slot;
  const table = ["| " + (named ? "Workflow" : "Upgrade command") + " | `ExtendProgram` allowed | `ExtendProgram` disabled |",
    "| --- | --- | --- |"];
  const notes = changes.map(c => "**" + c.text + "**");
  if (groups.length > 1 && [0,1].every(i => groups.some(w => verdict(w.pair[i]) === "failed"))) {
    notes.push("Neither local rule passed every workflow.");
  }
  const rows = [];
  function add(name, runs, detailName=name) {
    table.push("| " + name + " | " + runs.map(run => installCell(run,limited)).join(" | ") + " |");
    rows.push([detailName,...runs.map(({code,bytes}) => (code === null ? "interrupted" : "exit " + code) + ", " + bytes)]);
    const reasons = runs.map(run => clientNote(run.diagnostic));
    for (const message of new Set(reasons.filter(Boolean))) {
      const rule = reasons[0] === reasons[1] ? "both rules" : reasons[0] === message ? "extension allowed" : "extension disabled";
      notes.push(name + " (" + rule + ") · Client reported " + message + ".");
    }
  }
  groups.forEach(({name,base,pair},i) => {
    const prefix = named ? name + " · " : "";
    if (base) add(prefix + "Reference",base);
    if (named) add(base ? prefix + "Proposed" : name,pair);
    else add("Proposed",pair,"Candidate");
    if (reviews[i].next) notes.push(prefix + reviews[i].next);
  });
  const growth = before.toLocaleString("en-US") + " → " + after.toLocaleString("en-US") + " bytes";
  const body = ["**Goal** · Install the exact larger build under both rules (" + growth + ")." +
    (limited ? " Each local payer starts with **" + sol(balanceLamports) + "**." : ""),"",...table,""];
  for (const note of notes) body.push(note,"");
  body.push("**Local " + (version ? "Agave " + version : "validators") + "** · Automatic resizing ([SIMD-0433](https://github.com/solana-foundation/solana-improvement-documents/blob/main/proposals/0433-loader-v3-set-program-data-to-elf-length.md)) was enabled in every local run. " +
    "It lets direct `Upgrade` grow the program even before [SIMD-0685](https://solana.com/upgrades/simpler-program-deploys) removes `ExtendProgram`.","",
    (target ? "**Target cluster (read-only)** · " : "**Target cluster** · ") + rollout);
  const tests = "Run application tests locally on the upgraded build.";
  const scope = "**Untested** · Application behavior and upgrades without automatic resizing.";
  if (status === "passed" && reviews.some(r => r.steps)) {
    const steps = [];
    if (!target) steps.push("Check SIMD-0433 activation on the target cluster with a read-only lookup.");
    steps.push((target ? "Rehearse" : "If active, rehearse") + " direct `Upgrade` locally without the separate extension.", tests);
    body.push("",scope,"","**Before release**","",...steps.map((step,i) => (i+1) + ". " + step));
  } else body.push("",scope + (status === "passed" ? " " + tests : ""));
  const details = ["| " + (named ? "Workflow" : "Upgrade command") + " | Removal off | Removal on |",
    "| --- | --- | --- |", ...rows.map(row => "| " + row.join(" | ") + " |")].join("\n");
  return {status,missing,headline,body:body.join("\n"),details,rows,comparisons};
}
