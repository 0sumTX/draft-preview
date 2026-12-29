// Rebuild the review from bounded observations. Report text and shell commands never supply Markdown.
function validPair(runs) {
  return Array.isArray(runs) && runs.length === 2 && runs.every(run => run &&
    (run.code === null || (Number.isInteger(run.code) && run.code >= 0 && run.code <= 255)) &&
    ["candidate installed","original installed","other bytes","bytes unknown"].includes(run.bytes));
}

function verdict({code,bytes}) {
  if (code === 126 || code === 127 || code === null) return "unverified";
  if (code !== 0) return "failed";
  return bytes === "candidate installed" ? "installed" : "unverified";
}

function cell(run) {
  const result = verdict(run);
  if (result === "installed") return "✅ Installed";
  const state = run.bytes === "candidate installed" ? "new build installed" :
    run.bytes === "original installed" ? "original remains" : run.bytes;
  return (result === "failed" ? "❌ Failed" : "⚠️ Unconfirmed") + " · " + state;
}

export function runtimeReview({pair,base,target,before,after,extensions,version}) {
  if (!validPair(pair) || (base != null && !validPair(base)) ||
      (version !== undefined && (typeof version !== "string" || !/^\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(version))) ||
      ![before,after].every(Number.isSafeInteger) || before < 1 || after <= before ||
      !Array.isArray(extensions) || extensions.length > 2 || new Set(extensions).size !== extensions.length ||
      !extensions.every(name => name === "Candidate" || (base && name === "Reference"))) return null;
  const state = target?.state;
  // Earlier reports only returned a known removal state after confirming resizing.
  const resize = target?.resize === undefined ? (state === "unknown" ? "unknown" : "on") : target.resize;
  if (target != null && (!["devnet","mainnet-beta"].includes(target.cluster) ||
      ![state,resize].every(x => ["off","on","unknown"].includes(x)) ||
      ((state !== "unknown" || resize !== "unknown" || target.slot != null) &&
        !(Number.isSafeInteger(target.slot) && target.slot >= 0)))) return null;

  const outcomes = pair.map(verdict);
  const unmatched = target && (resize !== "on" || state === "unknown");
  const active = target && !unmatched && outcomes[state === "on" ? 1 : 0];
  const bothFailed = outcomes.every(x => x === "failed");
  const missing = outcomes.includes("unverified") || base?.some(run => verdict(run) === "unverified");
  const status = bothFailed || active === "failed" ? "failed" : missing || unmatched ? "incomplete" :
    outcomes.includes("failed") ? "changed" : "passed";
  const label = {on:"active",off:"inactive",unknown:"unknown"};
  const rollout = !target ? "Activation unchecked" : state === "unknown" && resize === "unknown" ? target.cluster + " activation unknown" :
    target.cluster + " · SIMD-0433 automatic resizing " + label[resize] + " · SIMD-0685 removal " +
    label[state] + " at finalized slot " + target.slot;
  const improved = base && verdict(base[0]) === "installed" && verdict(base[1]) === "failed" &&
    base[1].bytes === "original installed";
  const headline = {
    passed: "✅ Proposed upgrade installed as expected with ExtendProgram disabled",
    changed: "Advisory · Command failed with ExtendProgram " + (outcomes[1] === "failed" ? "disabled" : "allowed"),
    failed: bothFailed ? "Upgrade command failed under both rules" : "Command failed under the observed " + target?.cluster + " rule",
    incomplete: "Upgrade comparison incomplete",
  }[status];
  const row = (name,runs) => "| " + name + " | " + runs.map(cell).join(" | ") + " |";
  const table = ["| Upgrade command | `ExtendProgram` allowed | `ExtendProgram` disabled |",
    "| --- | --- | --- |", ...(base ? [row("Reference",base)] : []),row("Proposed",pair)];
  const failed = pair.filter(run => verdict(run) === "failed");
  let next;
  if (failed.some(run => run.bytes === "candidate installed")) next = "The new build landed despite a command failure. Check the steps after installation before retrying.";
  else if (missing) next = "Check the command, program ID and installed bytes before relying on this result.";
  else if (unmatched && !bothFailed) next = resize === "off"
    ? "Neither local rule matches this cluster. Testing with automatic resizing disabled requires a separate setup."
    : "Recheck cluster activation before deciding which result applies.";
  else if (status === "passed" && improved) {
    next = (extensions.includes("Reference") ? "The reference used `ExtendProgram` when allowed. " : "") +
      "With `ExtendProgram` disabled, the reference failed to replace the original build.";
  } else if (extensions.includes("Candidate") && outcomes[1] === "failed" && outcomes[0] === "installed") {
    next = "The proposed command used `ExtendProgram` when allowed. Try a direct `Upgrade` locally under both rules.";
  } else if (status !== "passed") next = "Inspect the failed command before retrying. The exit code alone does not explain the failure.";
  const growth = before.toLocaleString("en-US") + " → " + after.toLocaleString("en-US") + " bytes";
  const body = ["**Goal** · Install the exact larger build under both rules (" + growth + ").","",...table,""];
  if (next) body.push(next,"");
  body.push("**Local " + (version ? "Agave " + version : "validators") + "** · Automatic resizing ([SIMD-0433](https://github.com/solana-foundation/solana-improvement-documents/blob/main/proposals/0433-loader-v3-set-program-data-to-elf-length.md)) was enabled in every local run. " +
    "It lets direct `Upgrade` grow the program even before [SIMD-0685](https://solana.com/upgrades/simpler-program-deploys) removes `ExtendProgram`.","",
    (target ? "**Target cluster (read-only)** · " : "**Target cluster** · ") + rollout);
  const tests = "Run application tests locally on the upgraded build.";
  const scope = "**Untested** · Application behavior and upgrades without automatic resizing.";
  if (status === "passed" && improved && extensions.includes("Reference")) {
    const steps = [];
    if (!target) steps.push("Check SIMD-0433 activation on the target cluster with a read-only lookup.");
    steps.push((target ? "Rehearse" : "If active, rehearse") + " direct `Upgrade` locally without the separate extension.", tests);
    body.push("",scope,"","**Before release**","",...steps.map((step,i) => (i+1) + ". " + step));
  } else body.push("",scope + (status === "passed" ? " " + tests : ""));
  return {status,missing,headline,body:body.join("\n")};
}
