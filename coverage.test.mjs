import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { removedTests } from "./coverage.mjs";
import { formatComment, parseEvidenceLocator } from "./lib.mjs";
import { observeLogs } from "./surfpool.mjs";

test("PR base comparison catches deleted test files and skipped tests despite unchanged count, ignores moves and the working tree", async t => {
  const dir = mkdtempSync(join(tmpdir(), "draft-coverage-"));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const git = (...args) => execFileSync("git", args, {cwd:dir,encoding:"utf8"}).trim();
  const commit = () => {
    git("add", ".");
    git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "tests");
    return git("rev-parse", "HEAD");
  };
  git("init", "-q", "-b", "main");
  mkdirSync(join(dir,"tests"));
  const put = (name, src) => writeFileSync(join(dir, "tests", name), src);
  put("old.rs", "#[tokio::test]\nasync fn withdraw_all() {}\n#[test]\nfn deposit() {}");
  put("pool.ts", 'it("pays the owner", () => {});\ntest("swap", () => {});\n// it("comment", () => {})');
  put("ignored.rs", "#[test]\nfn redeem() {}\n#[test]\nfn repay() {}\n#[test]\nfn borrow() {}");
  put("focus.ts", 'it("deposit", ok); test("redeem tokens", ok);');
  const base = commit();
  git("checkout", "-qb", "pr");
  git("rm","-q","tests/old.rs");
  put("new.rs", "#[test]\nfn deposit() {}\n#[test]\nfn new_case() {}");
  put("pool.ts", 'it.skip("pays the owner", () => {});\ntest("another", () => {});');
  put("moved.ts", 'test("swap", () => {});');
  put("ignored.rs", '/*\n#[test]\nfn redeem() {}\n*/\n#[ignore = "flaky"]\n#[test]\nfn repay() {}\n#[test]\n#[ignore]\nfn borrow() {}');
  put("focus.ts", 'it.only("deposit", ok); test("redeem tokens", {skip:true}, ok);');
  const head = commit();
  git("checkout","-q","main");
  git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "merge", "--no-ff", "-qm", "merge", head);
  put("new.rs", "#[test]\nfn withdraw_all() {}");
  const lost = await removedTests(dir, base, head);
  assert.deepEqual(lost.filter(x => !x.focused).map(x => x.name).sort(),
    ["borrow","pays the owner","redeem","redeem tokens","repay","withdraw_all"]);
  assert.deepEqual(lost.filter(x => x.focused).map(x => x.name), ["deposit"]);
  assert.equal(lost.find(x => x.name === "pays the owner").line, 1);
  const body = formatComment({ kind:"verify", verifyCmdRan:true, verifyCmdOk:true, removedTests:lost });
  assert.match(body, /Test.*removed or renamed/i);
  assert.match(body, /Focused tests.*deposit.*focus\.ts:1/);
  assert.equal(lost.find(x => x.name === "withdraw_all").file, "tests/old.rs");
  const rustWarning = formatComment({kind:"verify", removedTests:lost.filter(x => x.file === "tests/old.rs")});
  assert.match(rustWarning, /withdraw_all.*tests\/old.rs:1/);
  assert.doesNotMatch(body,/No longer tested/);
  assert.equal(parseEvidenceLocator(body).verify, "incomplete");
  assert.match(rustWarning, /equivalent/i);
  assert.match(body, /focus\s+setting/i);
  const event = join(dir, "event.json"), output = join(dir, "outputs");
  writeFileSync(event, JSON.stringify({pull_request:{base:{sha:base},head:{sha:head}}}));
  const summary = execFileSync(process.execPath, [fileURLToPath(new URL("./index.mjs", import.meta.url)), "verify"], {
    cwd:dir, encoding:"utf8", env:{PATH:process.env.PATH, HOME:dir, GITHUB_EVENT_PATH:event, GITHUB_OUTPUT:output, VERIFY_CMD:"true", COMMENT:"false"},
  });
  assert.match(summary, /::warning::Draft.*coverage/);
  assert.match(readFileSync(output,"utf8"), /coverage-warning=true[\s\S]*verify-status=incomplete/);
  assert.equal(await removedTests(dir, "a".repeat(40), head), null);
});

const scope = "a".repeat(16);
function observation(frames, previous, props = {}) {
  const trace = {calls:0,failed:0,paths:new Set(),scope,rechecked:true,commandOk:true};
  for (const [ix, result] of frames) {
    observeLogs(trace,"Target",[
      "Program Target invoke [1]", ...(ix ? ["Program log: Instruction: " + ix] : []),
      "Program Other invoke [2]", "Program log: Instruction: Borrow", "Program Other success",
      "Program Target consumed 240 of 1000 compute units",
      "Program Target " + (result === "ok" ? "success" : "failed: 6000"),
    ]);
  }
  return formatComment({kind:"verify", verifyCmdRan:true, verifyCmdOk:true, surfpool:trace,
    previousEvidence:previous && parseEvidenceLocator(previous), ...props});
}
const all = [["Deposit","ok"],["Withdraw","ok"],["Withdraw","err"]];
const lost = [["Deposit","ok"],["Deposit","ok"],["Withdraw","err"]];

test("losing only successful withdrawals warns on green runs until restored, even through a build failure", () => {
  const first = observation(all);
  assert.doesNotMatch(first, /No longer tested|Borrow/);
  const warning = observation(lost, first);
  assert.match(warning, /⚠️.*No longer tested.*Withdraw.*success/i);
  assert.equal(parseEvidenceLocator(warning).coverageWarning,true);
  assert.doesNotMatch(warning, /Verification passed|Borrow|Fixed ·/);
  assert.equal(parseEvidenceLocator(warning).verify, "incomplete");
  const failed = formatComment({kind:"failed",failedStage:"build",previousEvidence:parseEvidenceLocator(warning)});
  assert.equal(parseEvidenceLocator(failed).verify, "skipped");
  const rerun = observation(lost,failed);
  assert.match(rerun,/No longer tested/);
  const restored = observation(all,rerun);
  assert.doesNotMatch(restored, /No longer tested/);
  assert.equal(parseEvidenceLocator(restored).verify, "passed");
  assert.match(observation([],first),/No longer tested.*Withdraw/);
});

test("unknown, partial, failed and unrelated runs cannot establish a loss", () => {
  const first = observation(all);
  const prev = parseEvidenceLocator(first);
  assert.ok(prev.coverage);
  const other = {...prev, coverage:{...prev.coverage, scope:"b".repeat(16)}};
  assert.doesNotMatch(observation(lost, null, {previousEvidence:other}), /No longer tested/);
  const failed = observation(lost, first, {kind:"failed", failedStage:"verify",verifyCmdOk:false});
  assert.doesNotMatch(failed, /No longer tested/);
  assert.equal(parseEvidenceLocator(failed).verify, "failed");
  const partial = observation([], first, {surfpool:{calls:1,failed:0,scope,partial:true,paths:new Set()}});
  assert.doesNotMatch(partial, /No longer tested/);
  assert.equal(parseEvidenceLocator(partial).verify, "incomplete");
  assert.match(partial, /coverage comparison incomplete/i);
  assert.match(observation(lost,partial), /No longer tested/);
  assert.doesNotMatch(observation(lost, observation(all, null, {kind:"failed", failedStage:"verify",verifyCmdOk:false})), /No longer tested/);
});

test("instruction names in a nested program never become target coverage and malformed history is ignored", () => {
  const trace = {calls:0,failed:0,paths:new Set()};
  observeLogs(trace, "Target", [
    "Program Target invoke [1]", "Program Other invoke [2]", "Program log: Instruction: Withdraw",
    "Program Other success", "Program Target success",
  ]);
  assert.deepEqual([...trace.paths], ["*:ok"]);
  const previousEvidence = {coverage:{scope,paths:["Withdraw:ok","<img>:ok"]}};
  const body = observation(lost, null, {previousEvidence});
  assert.doesNotMatch(body,/No longer tested|<img>/);
});

test("an unlabeled program losing its success path warns even if rejection tests still pass", () => {
  const first = observation([["","ok"],["","err"]]);
  const next = observation([["","err"]],first);
  assert.match(next,/No longer tested.*successful call/i);
  assert.equal(parseEvidenceLocator(next).verify, "incomplete");
});

test("a passing suite that only reached the PR program for a rejection cannot verify its success path", () => {
  const body = observation([["Withdraw","err"]], null, {draftReport:{
    status:"passed", reported_status:"passed", suite:"vault", behavior:{status:"matched"}, checks:{total:2,passed:2},
  }});
  assert.equal(parseEvidenceLocator(body).verify, "incomplete");
  assert.match(body, /only rejections/i);
  assert.doesNotMatch(body, /Behavior matched|Verification passed/);
});

test("an incomplete rerun preserves an existing loss until a complete run restores it", () => {
  const prior = observation(lost, observation(all));
  const skipped = observation(lost, prior, {draftReport:{
    status:"incomplete", reported_status:"incomplete", suite:"vault", checks:{total:3,passed:2,skipped:1},
  }});
  assert.equal(parseEvidenceLocator(skipped).coverageWarning, true);
  assert.match(skipped, /Withdraw.*success/);
  assert.equal(parseEvidenceLocator(observation(all, skipped)).verify, "passed");
});

test("lost instruction labels are inconclusive and leave the named baseline intact", () => {
  const noNames = observation([["","ok"],["","ok"],["","err"]], observation(all));
  assert.equal(parseEvidenceLocator(noNames).verify, "incomplete");
  assert.match(noNames, /labels/i);
  assert.doesNotMatch(noNames, /No longer tested/);
  assert.match(observation(lost, noNames), /No longer tested.*Withdraw/);
});

test("64 named outcomes fit alongside program totals and overflow never silently resets history", () => {
  const entries = Array.from({length:64}, (_,i) => ["Ix"+i,i === 0 ? "err" : "ok"]);
  const first = observation(entries);
  assert.equal(parseEvidenceLocator(first).verify, "passed");
  assert.match(observation(entries.slice(0,-1), first), /No longer tested.*Ix63/);
  const extra = ["Added","ok"];
  for (const over of [observation([...entries,extra]), observation([...entries.slice(1),extra], first)]) {
    assert.equal(parseEvidenceLocator(over).verify,"incomplete");
    assert.match(over,/coverage comparison incomplete/i);
    assert.equal(parseEvidenceLocator(observation(entries, over)).verify,"incomplete");
  }
});

test("a late call in a truncated trace cannot be declared missing", () => {
  const many = Array.from({length:80}, (_,i) => ["Swap"+i,"ok"]);
  const over = observation([...many, ...all], observation(all));
  assert.equal(parseEvidenceLocator(over).verify, "incomplete");
  assert.doesNotMatch(over, /No longer tested/);
});

test("a new focused suite warns even when every declaration remains", async () => {
  const {namedTests} = await import("./check.mjs");
  const cases = namedTests("vault.test.ts", 'describe.only("vault", () => { it("swap", fn); it("mint", fn); });');
  const focused = cases.filter(t => t.focused);
  assert.deepEqual(focused.map(t => t.name), ["vault"]);
  const body = formatComment({kind:"verify",verifyCmdRan:true,verifyCmdOk:true,removedTests:focused});
  assert.equal(parseEvidenceLocator(body).coverageWarning, true);
  assert.equal(parseEvidenceLocator(body).verify,"incomplete");
  assert.match(body, /Focused tests.*vault/);
  assert.doesNotMatch(body, /Tests removed or renamed/);
});
