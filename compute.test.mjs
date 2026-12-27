import assert from "node:assert/strict";
import { test } from "node:test";
import { formatComment, parseEvidenceLocator } from "./lib.mjs";
import { observeLogs } from "./surfpool.mjs";
import { messageKey } from "./compute.mjs";

const scope = "a".repeat(16);
function key({ version = false, nonce = 1, account = 2, amount = 3, method = "simulateTransaction" } = {}) {
  const packet = Buffer.concat([
    Buffer.from([1]), Buffer.alloc(64, nonce), Buffer.from(version ? [128,1,0,1,2] : [1,0,1,2]),
    Buffer.alloc(32, account), Buffer.alloc(32, 9), Buffer.alloc(32, nonce),
    Buffer.from([1,1,1,0,1,amount]), Buffer.alloc(version ? 1 : 0),
  ]);
  return messageKey({method, params:[packet.toString("base64"), {encoding:"base64"}]});
}

function run(calls, previous, options = {}) {
  const trace = {calls:0,failed:0,paths:new Set(),scope,rechecked:true,commandOk:true};
  for (const [id, cu, extra = [], end = "success"] of calls) {
    observeLogs(trace, "Swap", ["Program Swap invoke [1]", ...extra,
      "Program Swap consumed " + cu + " of 200000 compute units", "Program Swap " + end], id);
  }
  return formatComment({kind:"verify", verifyCmdRan:true, verifyCmdOk:true, surfpool:trace, commentScope:scope,
    previousEvidence:previous && parseEvidenceLocator(previous), ...options});
}

const logs = ["Program log: Instruction: SwapXForY", "Program log: private payload", "Program log: 0x1, 0x2, 0x3, 0x4, 0x5"];
const quiet = [[key(),1615]];
const loud = [[key({nonce:7}),1934,logs]];

test("only signatures and recent blockhash vary across matching legacy and v0 messages", () => {
  for (const version of [false,true]) {
    const id = key({version});
    assert.match(id, /^[a-f0-9]{24}$/);
    assert.equal(id, key({version, nonce:7}));
    for (const change of [{amount:4}, {account:4}, {method:"sendTransaction"}, {version:!version}]) {
      assert.notEqual(id, key({version, ...change}));
    }
  }
  for (const params of [[], ["ignored"], ["AA==", {encoding:"base64"}], [true,{encoding:"base64"}]]) {
    assert.equal(messageKey({method:"simulateTransaction",params}), undefined);
  }
});

test("surfaces log growth on a matching call despite a bigger unchanged peak and preserves the first clean reference", () => {
  const big = [key({amount:4}),4000];
  const first = run([...quiet,big]);
  const second = run([big,...loud], first);
  const failed = formatComment({kind:"failed", failedStage:"build", commentScope:scope, previousEvidence:parseEvidenceLocator(second)});
  for (const body of [second,run(loud,failed)]) {
    assert.match(body, /Compute.*SwapXForY.*1,615 → 1,934 CU.*\+319.*3.*log.*300 CU/i);
    assert.doesNotMatch(body, /private payload/);
    const evidence = parseEvidenceLocator(body);
    assert.equal(evidence.verify, "passed");
    assert.equal(evidence.diagnosis.delta_cu,319);
    assert.equal(evidence.diagnosis.current.estimated_log_cu,300);
    assert.match(body, /compute\s+increase/i);
  }
});

test("a lost label can still show a CU change without resolving coverage", () => {
  const result = parseEvidenceLocator(run(quiet,run(loud)));
  assert.equal(result.verify,"incomplete");
  assert.equal(result.diagnosis.delta_cu,-319);
  assert.equal(result.diagnosis.current.name,undefined);
  assert.equal(result.diagnosis.baseline.name,"SwapXForY");
});

test("unchanged messages select the highest successful cost regardless of order", () => {
  const calls = [...quiet,[key({amount:5}),1620]];
  const {diagnosis} = parseEvidenceLocator(run([...calls].reverse(),run(calls)));
  assert.equal(diagnosis.delta_cu,0);
  assert.equal(diagnosis.current.cu,1620);
});

test("log costs stay local to the frame and direct CPI totals include a grandchild only once", () => {
  const nested = ["Program Fee invoke [2]", "Program log: Instruction: Secret",
    "Program Child invoke [3]", "Program Child consumed 800 of 20000 compute units", "Program Child success",
    "Program Fee consumed 950 of 30000 compute units", "Program Fee success"];
  const first = run([[key(),2000,[...logs,...nested,"Program log: " + "é".repeat(70)]]]);
  assert.doesNotMatch(first, /Secret/);
  assert.match(first,/Compute.*SwapXForY.*950 CU.*440 CU/);
  const second = run([[key(),3000,[...logs,...nested,...nested]]], first);
  assert.match(second,/Compute.*\+1,000.*CPI.*\+950 CU/);
  const missing = run([[key(),3000,nested.filter(l => !l.includes("Fee consumed"))]], first);
  assert.equal(parseEvidenceLocator(missing).diagnosis.current.cpi_cu,null);
  assert.doesNotMatch(missing,/CPI.*-950 CU/);
});

test("different, repeated, failed or malformed samples cannot establish a compute change", () => {
  const first = run(quiet);
  const bad = first.replace('"cu":1615','"cu":-1');
  for (const body of [
    run(loud, bad), run(loud, run([...quiet,...quiet])), run([...loud,...loud],first),
    run([...loud, [key(), 500, [], "failed: 6000"]],first),
    run(loud,run([[key({amount:7}),1615]])), run(loud, run([[key(),1615,[],"failed: 6000"]])),
    run(loud,run(quiet, null, {kind:"failed",failedStage:"verify",verifyCmdOk:false})),
    run(loud,first,{commentScope:"b".repeat(16)}), run(loud,first,{historyUnavailable:true}),
    run(loud,first,{kind:"failed",failedStage:"binary"}),
  ]) assert.equal(parseEvidenceLocator(body).diagnosis?.delta_cu,undefined);
});
