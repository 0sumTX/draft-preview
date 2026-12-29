import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { checkBinaryHash, formatComment } from "./lib.mjs";
import { gate, installed, result, targetGate } from "./runtime.mjs";
import { parseDraftReport, reconcileVerification } from "./report.mjs";

const feature = { owner:"Feature111111111111111111111111111111111111", data:["AQcAAAAAAAAA","base64"] };
const pending = { owner:"11111111111111111111111111111111", data:["","base64"] };
test("gate activation needs a valid Feature account at or before the observed slot", () => {
  assert.equal(gate(feature,7),"on");
  assert.equal(gate(pending,7),"off");
  assert.equal(gate({...feature,data:["AAAAAAAAAAAA","base64"]},7),"off");
  for (const account of [null,{}, {...feature,owner:"other"}, {...feature,data:["AQ==","base64"]}, {...feature,data:["AQcAAAAAAAAA","jsonParsed"]}]) {
    assert.equal(gate(account,7),"unknown");
  }
  assert.equal(gate(feature,6),"unknown");
});

test("a failed cluster read or wrong genesis never substitutes a forecast for activation", async () => {
  for (const rpc of [async()=>{throw Error("private")},async()=>"wrong"]) {
    assert.equal((await targetGate("devnet",rpc)).state,"unknown");
  }
  const calls = [];
  const live = await targetGate("devnet",async (url,method,params) => {
    calls.push({url,method,params});
    return method === "getGenesisHash" ? "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG" :
      {context:{slot:123},value:[pending,feature]};
  });
  assert.deepEqual(live,{cluster:"devnet",state:"off",resize:"on",slot:123});
  assert.equal(calls[1].params[1].commitment,"finalized");
  await assert.rejects(targetGate("https://other.invalid"),/cluster/);
});

test("a partial cluster read keeps both feature observations but cannot select a local rule", async () => {
  for (const [removal,resizing,state,resize] of [
    [pending,pending,"off","off"], [feature,null,"on","unknown"], [null,feature,"unknown","on"],
  ]) {
    const target = await targetGate("devnet", async (url,method) =>
      method === "getGenesisHash" ? "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG" :
        {context:{slot:123},value:[removal,resizing]});
    assert.deepEqual(target,{cluster:"devnet",slot:123,state,resize});
    for (const pair of [[ok,ok],[ok,failed],[failed,ok]]) {
      const {report,markdown,exit} = result({...meta,target,pair,base:[ok,failed],extensions:["Reference"]});
      assert.equal(report.status,"incomplete");
      assert.match(report.summary,new RegExp("resizing " + resize));
      assert.equal(exit,0);
      const parsed = parseDraftReport(report);
      assert.ok(parsed.ok);
      const pr = formatComment({kind:"verify",draftReport:parsed.report,binarySha256:meta.to,verifyCmdRan:true,verifyCmdOk:true});
      for (const text of [pr,markdown]) {
        const top = text.split("<details>")[0];
        const label = {on:"active",off:"inactive",unknown:"unknown"};
        assert.ok(top.includes("automatic resizing " + label[resize]));
        assert.ok(top.includes("removal " + label[state] + " at finalized slot 123"));
        assert.equal(top.includes("automatic resizing disabled requires a separate setup"),resize === "off");
        assert.doesNotMatch(top,/switch to direct|try a direct|failed under the observed|Before release|rehearse direct/i);
      }
    }
    assert.equal(result({...meta,target,pair:[failed,failed]}).exit,1);
  }
});

test("the installed build is identified by exact ProgramData bytes on a confirmed read", async () => {
  const owner = "BPFLoaderUpgradeab1e11111111111111111111111";
  const program = {owner,executable:true,data:{parsed:{info:{programData:"data"}}}};
  const old = Buffer.from([1]), next = Buffer.from([1,2]);
  const header = Buffer.alloc(45);
  header.writeUInt32LE(3);
  const inspect = async (bytes, suffix = "") => {
    const reads = [];
    const state = await installed("local","program",old,next,async (url,method,[id,options]) => {
      reads.push([id,options.commitment]);
      if (id === "program") return {value:program};
      if (bytes === null) throw Error("private command output");
      return {value:{owner,data:[bytes.toString("base64") + suffix,"base64"]}};
    });
    assert.deepEqual(reads,[["program","confirmed"],["data","confirmed"]]);
    return state;
  };
  assert.equal(await inspect(Buffer.concat([header,old])),"original installed");
  assert.equal(await inspect(Buffer.concat([header,next])),"candidate installed");
  assert.equal(await inspect(Buffer.concat([header,next]),"!"),"bytes unknown");
  assert.equal(await inspect(Buffer.concat([header,next,Buffer.alloc(1)])),"other bytes");
  assert.equal(await inspect(Buffer.concat([Buffer.alloc(45),next])),"bytes unknown");
  assert.equal(await inspect(null),"bytes unknown");
});

const ok = {code:0,bytes:"candidate installed"};
const failed = {code:1,bytes:"original installed"};
const skipped = {code:0,bytes:"original installed"};
const meta = {version:"4.5.2", from:"a".repeat(64), to:"b".repeat(64), before:15000, after:30000};
function review(pair, state, base) {
  const {report,markdown,exit} = result({...meta, pair, base, target:{cluster:"devnet",state,slot:123}});
  const parsed = parseDraftReport(report);
  assert.ok(parsed.ok,parsed.error);
  assert.equal(parsed.report.summary,report.summary);
  const action = reconcileVerification({draftReport:parsed.report,binarySha256:meta.to,verifyCmdRan:true,verifyCmdOk:exit===0});
  assert.equal(action.verifyStatus,report.status);
  assert.equal(action.blocking,exit!==0);
  return {report,markdown,exit};
}
test("a command can fail before or after installing the candidate, and the review distinguishes both", () => {
  for (const bytes of ["original installed","candidate installed","other bytes","bytes unknown"]) {
    const {report,markdown,exit} = review([{code:1,bytes},{code:1,bytes}],"off");
    assert.equal(exit,1);
    assert.equal(report.status,"failed");
    assert.ok(markdown.includes(`| Candidate | exit 1, ${bytes} | exit 1, ${bytes} |`));
    const body = formatComment({kind:"failed",failedStage:"verify",draftReport:parseDraftReport(report).report,
      binarySha256:meta.to,verifyCmdRan:true,verifyCmdOk:false});
    assert.ok(body.includes(`Candidate · off exit 1, ${bytes}, on exit 1, ${bytes}`));
  }
});

test("a missing or interrupted command and an unproven install stay incomplete", () => {
  for (const run of [skipped,{code:0,bytes:"other bytes"},{code:0,bytes:"bytes unknown"},
    ...[126,127,null].map(code=>({code,bytes:"candidate installed"}))]) {
    const {report,exit} = review([ok,run],"on");
    assert.equal(exit,2);
    assert.equal(report.status,"incomplete");
    assert.ok(report.summary.includes("on " + (run.code === null ? "interrupted" : "exit " + run.code) + ", " + run.bytes));
  }
});

test("all four runs and extension evidence fit the review summary", () => {
  const run = {code:254,bytes:"candidate installed"};
  const {report} = result({...meta,pair:[ok,ok],base:[run,run],extensions:["Reference","Candidate"],
    target:{cluster:"mainnet-beta",state:"off",resize:"on",slot:Number.MAX_SAFE_INTEGER}});
  assert.equal(parseDraftReport(report).report.summary,report.summary);
  assert.match(report.summary,/Reference and Candidate used ExtendProgram/);
});

test("only the locally failing rule observed live blocks the selected cluster", () => {
  const note=review([ok,failed],"off");
  assert.equal(note.report.status,"changed");
  assert.equal(note.exit,0);
  assert.match(note.markdown,/inactive.*123/);
  assert.match(note.markdown,/advisory/i);
  assert.equal(review([ok,failed],"on").exit,1);
  assert.equal(review([failed,ok],"off").exit,1);
  assert.equal(review([failed,ok],"on").report.status,"changed");
  assert.equal(review([failed,failed],"off").exit,1);
  assert.equal(review([failed,failed],"unknown").exit,1);
  assert.equal(review([ok,failed],"unknown").exit,0);
  assert.equal(review([ok,skipped],"off").exit,2);
});

test("the PR shows measured extension evidence and never infers it from an exit code", () => {
  const pair = [ok,failed];
  const target = {state:"off",cluster:"devnet",slot:456};
  for (const extended of [false,true]) {
    const {report,markdown} = result({...meta,pair,target,extensions:extended ? ["Candidate"] : []});
    const body = formatComment({kind:"verify",draftReport:parseDraftReport(report).report,
      binarySha256:meta.to,verifyCmdRan:true,verifyCmdOk:true});
    assert.match(body,/SIMD-0685.*inactive at finalized slot 456/);
    assert.equal(body.includes("used `ExtendProgram`"),extended);
    for (const text of [body,markdown]) {
      assert.equal(text.includes("Try a direct `Upgrade` locally"),extended);
      assert.doesNotMatch(text,/Before release/);
    }
  }
});

test("CLI checks growth, candidate identity, report destination and cluster before starting project code", t => {
  const root = mkdtempSync(join(tmpdir(),"draft-simd-test-"));
  t.after(() => rmSync(root,{recursive:true,force:true}));
  writeFileSync(join(root,"old.so"),"a");
  writeFileSync(join(root,"new.so"),"ab");
  const cli = fileURLToPath(new URL("./cli.mjs",import.meta.url));
  const run = (extra,env={},to="new.so") => {
    const res = spawnSync(process.execPath,[cli,"runtime","old.so",to,"--test","true",...extra],
      {cwd:root,encoding:"utf8",env});
    assert.equal(res.status,2);
    return res.stderr;
  };
  assert.match(run([],{},"old.so"),/larger/);
  assert.match(run([],{DRAFT_SO_SHA256:"0".repeat(64)}),/SHA-256/);
  assert.match(run([],{DRAFT_SO_SHA256:checkBinaryHash(Buffer.from("ab"))}),/report-path/);
  assert.match(run([],{DRAFT_REPORT_PATH:"../outside.json"}),/workspace/);
  assert.match(run(["--cluster","not-a-cluster"]),/cluster/);
});
test("an unknown gate, missing deployment or missing reference never reports a verified comparison", () => {
  for (const test of [review([ok,failed],"unknown"),review([ok,ok],"unknown"),review([ok,skipped],"off"),review([ok,ok],"off",[ok,skipped])]) {
    assert.equal(test.report.status,"incomplete");
    assert.doesNotMatch(test.markdown,/fixed|compatible/i);
  }
});
test("a reference failure is visible alongside a successful candidate without claiming a protocol outage", () => {
  const {report,markdown,exit}=review([ok,ok],"off",[ok,failed]);
  assert.equal(report.status,"passed");
  assert.equal(exit,0);
  assert.match(markdown,/Reference.*exit 0, candidate installed.*exit 1, original installed/);
  assert.match(markdown,/Candidate.*exit 0, candidate installed.*exit 0, candidate installed/);
  assert.match(markdown,/4\.5\.2/);
  assert.match(markdown,/bbbbbbbbbbbb/);
  assert.doesNotMatch(markdown,/outage|safe to deploy/i);
});

test("the CLI and PR explain why installing the larger build is the intended outcome", () => {
  const {report,markdown} = result({...meta,pair:[ok,ok],base:[ok,failed],extensions:["Reference"]});
  const parsed = parseDraftReport(report).report;
  const review = formatComment({kind:"verify",draftReport:parsed,binarySha256:meta.to,verifyCmdRan:true,verifyCmdOk:true});
  for (const text of [review,markdown]) {
    const top=text.split("<details>")[0];
    assert.match(top,/proposed upgrade installed as expected with ExtendProgram disabled/i);
    assert.match(top,/Goal.*Install the exact larger build under both rules/);
    assert.match(top,/reference used `ExtendProgram` when allowed/i);
    assert.match(top,/disabled, the reference failed to replace the original build/);
    assert.match(top,/automatic resizing.*SIMD-0433.*every local run/i);
    assert.match(top,/direct `Upgrade`.*grow.*before.*SIMD-0685.*removes.*ExtendProgram/i);
    assert.deepEqual(top.trim().split("**Before release**\n\n").at(-1).split("\n"),[
      "1. Check SIMD-0433 activation on the target cluster with a read-only lookup.",
      "2. If active, rehearse direct `Upgrade` locally without the separate extension.",
      "3. Run application tests locally on the upgraded build.",
    ]);
    assert.match(top,/Untested.*application behavior.*without automatic resizing/i);
    assert.equal(top.match(/Run application tests/g)?.length,1);
    assert.match(top,/Local Agave 4\.5\.2/);
    assert.match(top,/15,000.*30,000/);
    assert.match(top,/Reference.*Installed.*Failed.*original/);
    assert.match(top,/Proposed.*Installed.*Installed/);
    assert.match(top,/activation unchecked/i);
    assert.doesNotMatch(top,/exit 0|Copy this prompt|Evidence|Deployment skipped|SHA-256/);
    assert.doesNotMatch(top,/proposed command used|fallback|safe to deploy/i);
  }
  const mismatch=formatComment({kind:"verify",draftReport:parsed,binarySha256:meta.from,verifyCmdRan:true,verifyCmdOk:true});
  assert.doesNotMatch(mismatch,/installed as expected/i);
  assert.match(mismatch,/mismatch/);
});

test("a read-only target observation leaves only local steps in the CLI and PR", () => {
  for (const state of ["on","off"]) {
    const target = {state,resize:"on",cluster:"mainnet-beta",slot:789};
    const {report,markdown} = result({...meta,pair:[ok,ok],base:[ok,failed],extensions:["Reference"],target});
    const pr = formatComment({kind:"verify",draftReport:parseDraftReport(report).report,
      binarySha256:meta.to,verifyCmdRan:true,verifyCmdOk:true});
    for (const text of [pr,markdown]) {
      const top = text.split("<details>")[0];
      assert.match(top,/Target cluster.*read-only.*mainnet-beta.*resizing active.*finalized slot 789/);
      assert.deepEqual(top.trim().split("**Before release**\n\n").at(-1).split("\n"),[
        "1. Rehearse direct `Upgrade` locally without the separate extension.",
        "2. Run application tests locally on the upgraded build.",
      ]);
      assert.doesNotMatch(top,/Check SIMD-0433|If active/);
      assert.equal(top.match(/Run application tests/g)?.length,1);
    }
  }
});

test("a confirmed resize feature permits direct Upgrade while removal is still inactive", () => {
  const {markdown}=review([ok,ok],"off",[ok,failed]);
  assert.match(markdown,/devnet.*automatic resizing active.*removal inactive at finalized slot 123/i);
  assert.doesNotMatch(markdown,/Confirm automatic resizing|reference used/i);
  const {markdown:unknown}=review([ok,ok],"unknown",[ok,failed]);
  assert.doesNotMatch(unknown,/automatic resizing active|removal active/i);
  const {report,markdown:both}=review([ok,ok],"on",[ok,ok]);
  assert.doesNotMatch(both,/reference failed|reference used|Before release|before removal/i);
  delete report.runtime.version;
  assert.ok(parseDraftReport(report).ok);
});

test("a partial install or missing evidence cannot be mistaken for a failed installation or a fix", () => {
  const partial = {code:1,bytes:"candidate installed"};
  const top = review([ok,partial],"on").markdown.split("<details>")[0];
  assert.match(top,/command failed.*devnet/i);
  assert.match(top,/new build landed despite a command failure/i);
  for (const text of [top,review([ok,skipped],"off").markdown,review([ok,ok],"off",[ok,partial]).markdown]) {
    assert.doesNotMatch(text,/reference failed to replace|Upgrade failed|Before release|rehearse direct `Upgrade`/i);
  }
});

test("the first screen distinguishes a future risk from a failure under the observed rule", () => {
  for (const [state,pattern] of [["off",/Advisory/],["on",/failed under.*devnet/i],["unknown",/activation unknown/i]]) {
    const {report,exit}=review([ok,failed],state);
    const body=formatComment({kind:exit?"failed":"verify",failedStage:exit?"verify":undefined,
      draftReport:parseDraftReport(report).report,binarySha256:meta.to,verifyCmdRan:true,verifyCmdOk:!exit});
    const top=body.split("<details>")[0];
    assert.match(top,pattern);
    assert.match(top,/ExtendProgram/);
    assert.doesNotMatch(top,/used ExtendProgram/);
  }
});

test("malformed or contradictory runtime evidence cannot supply a passing review", () => {
  const {report}=review([ok,ok],"off");
  for (const edit of [{version:"4.5.2\n# Success"},{version:["4.5.2"]},{pair:[ok,failed]},
    {target:{cluster:"[example](bad)",state:"on",slot:1}},{pair:[ok,{code:0,bytes:"<img>"}]},
    {extensions:["Candidate","Candidate"]}, {target:{cluster:"devnet",state:"on",resize:"off",slot:1}},
    {target:{cluster:"devnet",state:"on",resize:"bad",slot:1}}]) {
    assert.equal(parseDraftReport({...report,runtime:{...report.runtime,...edit}}).ok,false);
  }
});
