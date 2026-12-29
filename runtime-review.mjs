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

export function runtimeReview({pair,base,target,before,after,extensions}) {
  if (!validPair(pair) || (base != null && !validPair(base)) ||
      ![before,after].every(Number.isSafeInteger) || before < 1 || after <= before ||
      !Array.isArray(extensions) || extensions.length > 2 ||
      !extensions.every(name => name === "Candidate" || (base && name === "Reference"))) return null;
  const state = target?.state;
  if (target != null && (!["devnet","mainnet-beta"].includes(target.cluster) ||
      !["off","on","unknown"].includes(state) ||
      ((state !== "unknown" || target.slot != null) && !(Number.isSafeInteger(target.slot) && target.slot >= 0)))) return null;

  const outcomes = pair.map(verdict);
  const active = state === "on" ? outcomes[1] : state === "off" ? outcomes[0] : undefined;
  const bothFailed = outcomes.every(x => x === "failed");
  const missing = outcomes.includes("unverified") || base?.some(run => verdict(run) === "unverified");
  const status = bothFailed || active === "failed" ? "failed" : missing || state === "unknown" ? "incomplete" :
    outcomes.includes("failed") ? "changed" : "passed";
  const rollout = !target ? "Activation unchecked" : state === "unknown" ? target.cluster + " activation unknown" :
    target.cluster + " · removal " + (state === "on" ? "active" : "inactive") + " at finalized slot " + target.slot;
  const headline = {
    passed: "The proposed upgrade works without ExtendProgram",
    changed: "Advisory · Upgrade failed with ExtendProgram " + (outcomes[1] === "failed" ? "disabled" : "allowed"),
    failed: bothFailed ? "Upgrade command failed under both rules" : "Upgrade failed under the observed " + target?.cluster + " rule",
    incomplete: "Upgrade comparison incomplete",
  }[status];
  const row = (name,runs) => "| " + name + " | " + runs.map(cell).join(" | ") + " |";
  const table = ["| Upgrade command | `ExtendProgram` allowed | `ExtendProgram` disabled |",
    "| --- | --- | --- |", ...(base ? [row("Reference",base)] : []),row("Proposed",pair)];
  const failed = pair.filter(run => verdict(run) === "failed");
  let next;
  if (missing) next = "Check the command, program ID and installed bytes before relying on this result.";
  else if (state === "unknown" && !bothFailed) next = "Recheck cluster activation before deciding which result applies.";
  else if (failed.some(run => run.bytes === "candidate installed")) next = "The new build landed despite a command failure. Check the steps after installation before retrying.";
  else if (status === "passed" && base && verdict(base[1]) === "failed" && base[1].bytes === "original installed") {
    next = "With `ExtendProgram` disabled, the reference command left the original build in place. The proposed command installed the new build.";
  } else if (status === "passed") next = "Draft read back the exact new program bytes after both upgrades.";
  else if (extensions.includes("Candidate") && outcomes[1] === "failed" && outcomes[0] === "installed") {
    next = "The proposed command used `ExtendProgram`. Try a direct `Upgrade` and rerun both checks.";
  } else next = "Inspect the failed command before retrying. The exit code alone does not explain the failure.";
  const growth = before.toLocaleString("en-US") + " → " + after.toLocaleString("en-US") + " bytes";
  const body = [next,"",...table,""];
  if (extensions.includes("Reference") && status === "passed") {
    body.push("The reference used `ExtendProgram`. For this runtime, use `Upgrade` directly to grow the program.","");
  }
  body.push("**Local rehearsal** · " + growth + " · [SIMD-0685](https://solana.com/upgrades/simpler-program-deploys) · " + rollout,
    "","Draft checked installation only. Run application tests separately.");
  return {status,missing,headline,body:body.join("\n")};
}
