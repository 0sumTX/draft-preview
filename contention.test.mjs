import assert from "node:assert/strict";
import { test } from "node:test";
import { messageKey } from "./compute.mjs";
import { lockMessage, recordLocks } from "./contention.mjs";
import { formatComment, parseEvidenceLocator } from "./lib.mjs";
import { observeLogs } from "./surfpool.mjs";

const scope = "a".repeat(16);
const commit = "c".repeat(12);

// Recompile the static key list when account 12 moves from read-only to writable.
function swap(i, {write = false, payer = 70+i, pool = 30+i, version = 0, nonce = 1, amount = 3,
    method = "simulateTransaction", program = 5, reverse = false, extra = [], signer = false} = {}) {
  const keys = write ? [payer,pool,12,program] : [payer,pool,program,12];
  const indices = [keys.indexOf(pool), keys.indexOf(12)];
  const ix = [keys.indexOf(program),2,...(reverse ? indices.reverse() : indices),1,amount];
  const count = signer ? 2 : 1;
  const wire = Buffer.concat([
    Buffer.from([count]), Buffer.alloc(count * 64, nonce),
    Buffer.from([...(version === 0 ? [128] : []), count,0,write ? 1 : 2,keys.length]),
    ...keys.map(n => Buffer.alloc(32,n)), Buffer.alloc(32,nonce),
    Buffer.from([1+extra.length,...ix,...extra.flat(),...(version === 0 ? [0] : [])]),
  ]);
  return {method,params:[wire.toString("base64"),{encoding:"base64"}]};
}

const swaps = (writers = [], options) => Array.from({length:10}, (_, i) => swap(i,{write:writers.includes(i),...options}));
const all = Array.from({length:10}, (_, i) => i);
const logs = ["Program Swap invoke [1]","Program log: Instruction: SwapXForY",
  "Program Swap consumed 2245 of 200000 compute units","Program Swap success"];

function review(calls, previous, report = {}, flags = {}) {
  const trace = {calls:0,failed:0,paths:new Set(),scope,rechecked:true,commandOk:true};
  for (const call of calls) {
    observeLogs(trace, "Swap", call.logs ?? logs, messageKey(call), lockMessage(call) ?? null);
  }
  return formatComment({kind:"verify",verifyCmdRan:true,verifyCmdOk:true,commitSha:commit,commentScope:scope,
    surfpool:Object.assign(trace,flags),previousEvidence:previous && parseEvidenceLocator(previous),...report});
}

test("declared writes add one conflict per pair while the strict CU fingerprint still distinguishes writes", () => {
  for (const version of ["legacy",0]) {
    const before = swaps([],{version}), after = swaps(all,{version,nonce:8});
    const first = review(before);
    assert.equal(parseEvidenceLocator(first).contention,undefined);
    const warning = review(after.reverse(),first,{commitSha:"d".repeat(40)});
    const result = parseEvidenceLocator(warning);
    assert.equal(result.verify,"passed");
    assert.equal(result.coverageWarning,undefined);
    assert.equal(result.diagnosis.delta_cu,undefined);
    assert.deepEqual(result.contention,{matched_transactions:10,matched_pairs:45,baseline_conflicts:0,
      current_conflicts:45,new_conflicts:45,removed_conflicts:0,baseline_commit:commit,example:{instruction:1,account:2}});
    assert.match(warning,/⚠️.*New account conflicts.*45 of 45 matched transaction pairs gained a conflict/);
    assert.match(warning,/instruction 1, account 2/i);
    assert.match(warning,/account conflicts[\s\S]*Copy this prompt[\s\S]*write\s+access/i);
    assert.doesNotMatch(warning,/TPS|throughput|landing|AA{50}|0c0c0c0c0c0c0c0c/);
    const failed = formatComment({kind:"failed",failedStage:"build",commentScope:scope,previousEvidence:result});
    const rerun = review(after,failed);
    assert.deepEqual(parseEvidenceLocator(rerun).contention,result.contention);
    const restored = review(before,rerun);
    assert.equal(parseEvidenceLocator(restored).contention.new_conflicts,0);
    assert.doesNotMatch(restored,/New account conflicts/);
  }
});

test("one writer adds nine pairs and moving the sole writer adds eight despite unchanged totals", () => {
  const before = review(swaps());
  const one = review(swaps([0]),before);
  assert.equal(parseEvidenceLocator(one).contention.new_conflicts,9);
  const moved = review(swaps([1]).reverse(),review(swaps([0])));
  const change = parseEvidenceLocator(moved).contention;
  assert.equal(change.baseline_conflicts,9);
  assert.equal(change.current_conflicts,9);
  assert.equal(change.new_conflicts,8);
  assert.equal(change.removed_conflicts,8);
  assert.match(moved,/8 of 45 matched transaction pairs gained a conflict/);
  assert.match(moved,/8 removed/);
});

test("a shared payer already conflicts even when no instruction references it", () => {
  const opts = {payer:88};
  const body = review(swaps(all,opts),review(swaps([],opts)));
  assert.doesNotMatch(body,/New account conflicts/);
  const change = parseEvidenceLocator(body).contention;
  assert.equal(change.baseline_conflicts,45);
  assert.equal(change.current_conflicts,45);
  assert.equal(change.new_conflicts,0);
  assert.equal(change.example,undefined);
});

test("matching ignores signing and freshness but retains version, payer, signers, programs and ordered instruction data", () => {
  const call = swap(0);
  for (const options of [{method:"sendTransaction"},{version:"legacy"},{payer:101},{pool:35},{signer:true},
    {program:6},{reverse:true},{amount:4},{extra:[[2,1,3,0]]}]) {
    assert.notEqual(lockMessage(call).key,lockMessage(swap(0,options)).key);
  }
  assert.equal(lockMessage(call).key,lockMessage(swap(0,{nonce:4,write:true})).key);
  assert.notEqual(messageKey(call),messageKey(swap(0,{nonce:4,write:true})));
});

test("duplicates on either side and unmatched transactions are excluded before counting pairs", () => {
  const base = review([swap(0),swap(1),swap(2),swap(3),swap(0,{write:true})]);
  const next = review([swap(0),swap(1),swap(2,{write:true}),swap(3),swap(1),swap(4)],base);
  const change = parseEvidenceLocator(next).contention;
  assert.equal(change.matched_transactions,2);
  assert.equal(change.matched_pairs,1);
  assert.equal(change.new_conflicts,1);
  assert.equal(parseEvidenceLocator(review([swap(2),swap(4)],base)).contention,undefined);
});

test("a transaction counts once even for two program invocations and a later failure excludes the transaction", () => {
  const before = review([swap(0),swap(1)]);
  const repeated = {...swap(0,{write:true}),logs:[...logs,...logs]};
  const failure = {...repeated,logs:[...logs,"Program Other invoke [1]","Program Other failed: 6000"]};
  assert.equal(parseEvidenceLocator(review([repeated,swap(1)],before)).contention.new_conflicts,1);
  assert.equal(parseEvidenceLocator(review([failure,swap(1)],before)).contention,undefined);
});

test("a successful v1 transaction leaves the 45 v0 pairs comparable and makes the gap visible", () => {
  // Unsigned static-account v1 packet compiled with Kit 8.6.0.
  const wire = Buffer.concat([
    Buffer.from([0x81,1,0,2,12,0,0,0]), Buffer.alloc(32), Buffer.from([1,4]),
    ...[80,40,5,13].map(n => Buffer.alloc(32,n)),
    Buffer.from("400d03000000100002020100010303","hex"), Buffer.alloc(64),
  ]);
  const v1 = {method:"simulateTransaction", params:[wire.toString("base64"),{encoding:"base64"}]};
  const first = review(swaps());
  const mixed = review([...swaps(all),v1], first);
  const result = parseEvidenceLocator(mixed);
  assert.equal(result.contention?.new_conflicts,45);
  assert.equal(result.contention.matched_transactions,10);
  assert.equal(result.verify,"passed");
  assert.match(mixed,/45 of 45 matched/);
  assert.match(mixed,/1 of 11 successful transactions.*v1/);
  assert.match(mixed,/Unchecked requests.*#11 \(v1\)/);
  const gaps = review([v1, swap(0), {...v1,params:[]}, v1],first);
  assert.match(gaps,/Unchecked requests.*#1 \(v1\), #3 \(unreadable\), #4 \(v1\)/);
  assert.doesNotMatch(gaps,new RegExp(wire.toString("hex").slice(0,24)));
  assert.ok(!gaps.includes(v1.params[0]));
  const restored = review([...swaps(),v1],mixed);
  assert.equal(parseEvidenceLocator(restored).contention.new_conflicts,0);
  assert.match(restored,/1 of 11 successful transactions.*v1/);
  assert.doesNotMatch(restored,/New account conflicts/);
  assert.doesNotMatch(review(swaps(),restored),/Account access unchecked/);
  const only = review([v1],first);
  assert.match(only,/Account access unchecked.*1 of 1.*v1.*No comparison/);
  assert.equal(parseEvidenceLocator(only).contention,undefined);
  assert.equal(parseEvidenceLocator(review(swaps(all),only)).contention.new_conflicts,45);
  assert.doesNotMatch(review([{...v1,logs:["Program Swap invoke [1]","Program Swap failed: rejected"]}]),/Account access unchecked/);
});

test("unchecked requests past the review limit stay visible in the job log", t => {
  const log = t.mock.method(console, "log", () => {});
  const trace = {};
  for (let n=1; n<=65; n++) recordLocks(trace, {version:1}, n);
  assert.equal(trace.lockSkipped,65);
  assert.equal(trace.unchecked.length,64);
  assert.equal(trace.moreUnchecked,true);
  assert.deepEqual(log.mock.calls.map(call => call.arguments), [["Draft · Unchecked request #65 (v1)"]]);
});

test("unsupported wire formats, address lookups, invalid key indices and noncanonical packets are inconclusive", () => {
  const call = swap(0);
  const bytes = Buffer.from(call.params[0],"base64");
  const packet = b => ({...call,params:[b.toString("base64"),{encoding:"base64"}]});
  for (const invalid of [
    packet(Buffer.from([0x81])),packet(Buffer.alloc(4097,0x81)),
    {...call,params:[call.params[0]]},packet(bytes.subarray(0,-1)),packet(Buffer.concat([bytes,Buffer.alloc(1)])),
    packet(Buffer.concat([bytes.subarray(0,-1),Buffer.from([1])])),
    packet(Buffer.concat([bytes.subarray(0,-5),Buffer.from([42]),bytes.subarray(-4)])),
    packet(Buffer.concat([bytes.subarray(0,-2),Buffer.from([1,2,0])])),
    swap(0,{pool:12}),swap(0,{extra:[[2,128,0,0]]}),
  ]) {
    assert.equal(lockMessage(invalid),undefined);
    const body = review([swap(0),swap(1),invalid],review([swap(0),swap(1)]));
    assert.equal(parseEvidenceLocator(body).contention,undefined);
    assert.match(body,/Account access unchecked.*1 of 3 successful transactions.*No comparison/);
  }
});

test("partial, excessive, failed and unscoped evidence never establishes or replaces the first passing baseline", () => {
  const before = review(swaps());
  const after = swaps(all);
  for (const [report,flags] of [[{historyUnavailable:true}], [{kind:"failed",failedStage:"verify",verifyCmdOk:false}],
    [{commentScope:"b".repeat(16)}],[{},{partial:true}],[{},{commandOk:false}],[{},{rechecked:false}]]) {
    assert.equal(parseEvidenceLocator(review(after,before,report,flags)).contention,undefined);
    assert.equal(parseEvidenceLocator(review(after,review(swaps(),null,report,flags))).contention,undefined);
  }
  const many = Array.from({length:65}, (_,i)=>swap(i));
  const full = review(many.slice(0,64));
  assert.equal(parseEvidenceLocator(review(many.slice(0,64),full)).contention.matched_pairs,2016);
  const over = review(many,before);
  assert.equal(parseEvidenceLocator(over).contention,undefined);
  assert.match(over,/Account conflicts unavailable.*64/);
  assert.equal(parseEvidenceLocator(review(after,over)).contention.new_conflicts,45);
  assert.equal(parseEvidenceLocator(over).verify,"passed");
});

test("an independent coverage warning remains incomplete with measured conflict evidence and cannot seed a baseline", () => {
  const report = {removedTests:[{name:"withdraw",file:"tests/swap.rs",line:2}]};
  const before = review(swaps());
  const next = review(swaps(all),before,report);
  const result = parseEvidenceLocator(next);
  assert.equal(result.verify,"incomplete");
  assert.equal(result.coverageWarning,true);
  assert.equal(result.contention.new_conflicts,45);
  assert.match(next,/Tests removed or renamed/);
  assert.equal(parseEvidenceLocator(review(swaps(all),review(swaps(),null,report))).contention,undefined);
});

test("edited history cannot inject text, add duplicate cases, or fabricate a result from invalid pair bits", () => {
  const before = review([swap(0),swap(1)]);
  const {lockBaseline:base} = parseEvidenceLocator(before);
  assert.equal(base.conflicts,"00");
  for (const change of [{commit:"<img>"},{keys:base.keys.toReversed()},{keys:[base.keys[0],base.keys[0]]},
    {keys:["<img>",base.keys[1]]},{keys:Array(65).fill(base.keys[0])},{conflicts:"80"},{conflicts:"0000"},{conflicts:"zz"}]) {
    const edited = before.replace(JSON.stringify(base),JSON.stringify({...base,...change}));
    const next = review([swap(0,{write:true}),swap(1)],edited);
    assert.equal(parseEvidenceLocator(next).contention,undefined);
    assert.doesNotMatch(next,/<img>|New account conflicts/);
  }
  const warning = review([swap(0,{write:true}),swap(1)],before);
  for (const edit of [warning.replace('"matched_pairs":1','"matched_pairs":2'),
    warning.replace('"new_conflicts":1','"new_conflicts":-1'),warning.replace('"account":2','"account":"<img>"')]) {
    assert.equal(parseEvidenceLocator(edit).contention,undefined);
  }
});
