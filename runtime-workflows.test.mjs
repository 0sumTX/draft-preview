import assert from "node:assert/strict";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { formatComment } from "./lib.mjs";
import { parseDraftReport, reconcileVerification } from "./report.mjs";
import * as runner from "./runtime.mjs";

const meta = {version:"4.5.2",from:"a".repeat(64),to:"b".repeat(64),before:14992,after:314976};
const ok = {code:0,bytes:"candidate installed"};
const failed = {code:1,bytes:"original installed"};
const rejected = {...failed,diagnostic:{reason:"extend_rejected"}};
const regular = {name:"Regular deploy",pair:[ok,ok]};
const tutorial = {name:"Tutorial",pair:[ok,rejected],extensions:["Candidate"]};
const devnet = {cluster:"devnet",state:"off",resize:"on",slot:123};

function render(workflows, fields={}) {
  const {report,markdown,exit} = runner.result({...meta,workflows,...fields});
  const parsed = parseDraftReport(JSON.parse(JSON.stringify(report)));
  assert.ok(parsed.ok,parsed.error);
  const input = {draftReport:parsed.report,binarySha256:meta.to,verifyCmdRan:true,verifyCmdOk:exit===0};
  const action = reconcileVerification(input);
  assert.equal(action.verifyStatus,report.status);
  assert.equal(action.blocking,exit!==0);
  const pr = formatComment({...input,kind:exit?"failed":"verify",failedStage:exit?"verify":undefined});
  return {report,markdown,pr,exit};
}

test("each named workflow gets its own proposed command and optional reference", () => {
  const args = ["old.so","new.so","--workflow","Deploy","--base","before","--test","after",
    "--cluster","devnet","--workflow","Tutorial","--test","tutorial","--balance-sol","3"];
  const opts = runner.parseRuntimeArgs(args);
  assert.deepEqual(opts.workflows,[{name:"Deploy",base:"before",test:"after"},{name:"Tutorial",test:"tutorial"}]);
  assert.equal(opts.balanceLamports,3_000_000_000);
  assert.equal(opts.cluster,"devnet");
  assert.equal(runner.parseRuntimeArgs(["a","b","--workflow","CLI 4.4.2","--test","upgrade"]).workflows[0].name,"CLI 4.4.2");
  for (const flags of [
    ["--workflow","A"], ["--workflow","X","--test","x","--workflow","x","--test","y"],
    ["--test","x","--workflow","B","--test","y"], ["--test","x","--test","y"],
    ["--workflow","site.example","--test","x"], ["--workflow","a|b","--test","x"], ["--workflow","\n# green","--test","x"],
    ["--test","x","--balance-sol","-1"], ["--test","x","--cluster","devnet","--cluster","mainnet-beta"],
  ]) assert.throws(()=>runner.parseRuntimeArgs(["a","b",...flags]));
});

test("the failing path stays visible next to a working path and the selected rule decides blocking", () => {
  for (const [target,status,code] of [[devnet,"changed",0],[{...devnet,state:"on"},"failed",1],
    [{...devnet,state:"unknown"},"incomplete",0],[null,"changed",0]]) {
    const {report,exit,markdown,pr} = render([regular,tutorial],{target});
    assert.equal(report.status,status);
    assert.equal(exit,code);
    for (const text of [markdown,pr]) {
      const top = text.split("<details>")[0];
      assert.match(top,/Regular deploy.*Installed.*Installed/);
      assert.match(top,/Tutorial.*Installed.*original remains/);
      assert.match(top,/client reported.*ExtendProgram.*rejected/i);
      assert.match(text,/Tutorial.*exit 0.*exit 1/);
      if (status==="changed") assert.match(top,/Advisory.*Tutorial/i);
      if (!target) assert.match(top,/activation unchecked/i);
    }
  }
});

test("the two formerly identical comparisons name distinct workflows in both outputs", () => {
  const compare = name => render([{name,pair:[ok,ok],base:[ok,rejected],extensions:["Reference"]}]);
  const a = compare("Regular deploy"), b = compare("Tutorial");
  for (const key of ["markdown","pr"]) {
    assert.notEqual(a[key],b[key]);
    assert.match(a[key],/Regular deploy.*Reference.*Installed.*original remains/);
    assert.match(b[key],/Tutorial.*Proposed.*Installed.*Installed/);
    assert.match(b[key],/Tutorial.*Reference.*[Cc]lient reported/);
  }
});

test("an actual failure wins over missing evidence, which wins over an advisory", () => {
  const missing = {name:"Unverified",pair:[ok,{...ok,bytes:"original installed"}]};
  const broken = {name:"Broken",pair:[failed,failed]};
  for (const list of [[regular,missing,tutorial],[tutorial,missing,regular]]) {
    assert.equal(render(list).exit,2);
    assert.equal(render([broken,...list]).exit,1);
    assert.equal(render([...list,broken]).report.status,"failed");
  }
  assert.equal(render([{...regular,base:[failed,failed]}]).exit,0);
  const landed = render([regular,{name:"After",pair:[ok,{...failed,bytes:"candidate installed"}]}]);
  assert.match(landed.pr,/landed despite a command failure/i);
});

test("opposite local failures identify the lack of a common passing rule without assuming activation", () => {
  const other = {name:"Release",pair:[failed,ok]};
  const result = render([tutorial,other]);
  assert.equal(result.report.status,"changed");
  assert.match(result.pr,/Neither local rule passed every workflow/);
  assert.equal(render([tutorial,other],{target:devnet}).exit,1);
});

test("a limited payer shows observed funds separately from client-reported requirements", () => {
  const noFunds = {...failed,endLamports:3_000_000_000,diagnostic:{reason:"no_funds",requiredLamports:4_302_160_880}};
  const installed = {...ok,endLamports:910_396_360};
  const result = render([{name:"Tutorial",base:[noFunds,noFunds],pair:[installed,installed]}],{balanceLamports:3_000_000_000});
  for(const text of [result.markdown,result.pr]) {
    const top = text.split("<details>")[0];
    assert.match(top,/Tutorial · Proposed upgrade installed/);
    assert.match(top,/3 SOL/);
    assert.match(top,/client reported.*4\.30216088 SOL/i);
    assert.match(top,/0\.91039636 SOL left/);
    assert.doesNotMatch(top,/fee savings|saved|<script>/i);
  }
  assert.equal(result.exit,0);
});

test("an unavailable ending balance is never presented as zero or a fee", () => {
  const {pr}=render([{...regular,pair:[{...ok,endLamports:0},ok]}],{balanceLamports:1});
  assert.match(pr,/0\.000000001 SOL/);
  assert.match(pr,/0 SOL left.*balance unknown/);
});

test("untrusted names, reasons, balances and conflicting shapes cannot change or decorate a passing report", () => {
  const {report} = render([regular]);
  const bad = extra=>({...regular,pair:[ok,{...ok,...extra}]});
  for (const fields of [
    {pair:[ok,ok]}, {balanceLamports:-1}, {workflows:[]}, {workflows:[regular,regular]},
    {workflows:[{...regular,name:"more\n# hello"}]}, {workflows:[{...regular,name:"@user"}]},
    {workflows:[bad({diagnostic:{reason:"extend_rejected"}})]}, {workflows:[bad({endLamports:-1})]},
    {workflows:[bad({extended:true})]}, {workflows:[bad({version:"4.1.0"})]},
    {workflows:[{...regular,pair:[ok,failed]}]}, {workflows:[{...regular,base:[ok,{...failed,diagnostic:{reason:"<script>"}}]}]},
  ]) assert.equal(parseDraftReport({...report,runtime:{...report.runtime,...fields}}).ok,false);
});

test("client evidence is optional, bounded and cannot inject raw logs into a review", t => {
  const dir=mkdtempSync(join(tmpdir(),"runtime-diagnostic-"));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const path=join(dir,"reason.json");
  assert.equal(runner.readDiagnostic(path),undefined);
  for(const raw of ['{"reason":"no_funds","requiredLamports":-1}',"not JSON",
    '{"reason":"extend_rejected","message":"secret"}','{"reason":"unsupported_sbpf"}'+" ".repeat(4096)]) {
    writeFileSync(path,raw);
    assert.equal(runner.readDiagnostic(path),undefined);
  }
  writeFileSync(path,'{"reason":"unsupported_sbpf"}');
  assert.deepEqual(runner.readDiagnostic(path),{reason:"unsupported_sbpf"});
  symlinkSync(path,join(dir,"link"));
  assert.equal(runner.readDiagnostic(join(dir,"link")),undefined);
  const {pr}=render([{...tutorial,pair:[ok,failed]}]);
  assert.doesNotMatch(pr,/client reported|preflight rejected/i);
});
