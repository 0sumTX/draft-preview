import { createHash } from "node:crypto";
import { packetMessage } from "./compute.mjs";

export const MAX_TRANSACTIONS = 64;
const pairs = n => n * (n - 1) / 2;

// Writable flags can reorder static keys. Resolve every program and argument back to an address
// before matching. Keep the CU comparison stricter, including the original flags and indices.
export function lockMessage(call) {
  const packet = packetMessage(call);
  if (!packet) {
    // A v1 prefix rules out a duplicate legacy/v0 case. We don't decode its account access.
    const wire = call.params?.[0];
    if (call.params?.[1]?.encoding !== "base64" || typeof wire !== "string" || wire.length > 5464) return;
    const bytes = Buffer.from(wire,"base64");
    const signatures = bytes[1], accounts = bytes[41];
    if (bytes[0] === 0x81 && signatures >= 1 && signatures <= 12 && accounts >= signatures && accounts <= 64 &&
        bytes.length >= 42 + accounts * 32 + signatures * 64 && bytes.length <= 4096 &&
        bytes.toString("base64") === wire) return {version:1};
    return;
  }
  const {message, header, hash} = packet;
  const [signed, signedReadOnly, unsignedReadOnly, count] = message.subarray(header, header + 4);
  if (signedReadOnly >= signed || unsignedReadOnly > count - signed) return;
  const addresses = [], writes = new Map();
  for (let i = 0; i < count; i++) {
    const start = header + 4 + i * 32;
    const address = message.toString("hex", start, start + 32);
    addresses.push(address);
    if (i < signed ? i < signed - signedReadOnly : i < count - unsignedReadOnly) writes.set(address,null);
  }
  const accounts = new Set(addresses);
  if (accounts.size !== count) return;

  let offset = hash + 32;
  // A shortvec length in a 1,232-byte packet needs at most two bytes. Reject aliases.
  function length() {
    const first = message[offset++];
    if (first < 128) return first;
    const high = message[offset++];
    return high > 0 && high < 128 ? (first & 127) + high * 128 : -1;
  }
  const instructions = [];
  const n = length();
  if (n < 1) return;
  for (let i = 0; i < n; i++) {
    const program = message[offset++];
    const size = length();
    if (!program || program >= count || size < 0 || offset + size > message.length) return;
    const keys = [];
    for (let j = 0; j < size; j++) {
      const address = addresses[message[offset++]];
      if (!address) return;
      keys.push(address);
      if (writes.get(address) === null) writes.set(address,{instruction:i+1,account:j+1});
    }
    const bytes = length();
    if (bytes < 0 || offset + bytes > message.length) return;
    instructions.push([addresses[program],keys,message.toString("hex",offset,offset+bytes)]);
    offset += bytes;
  }
  // Loaded addresses need the lookup table state at execution.
  if ((header && length() !== 0) || offset !== message.length) return;
  const identity = [call.method,header,addresses[0],addresses.slice(0,signed).sort(),addresses.sort(),instructions];
  const key = createHash("sha256").update(JSON.stringify(identity)).digest("hex").slice(0,24);
  return {key,accounts,writes};
}

// Only local request numbers and fixed labels may appear in the review.
export function uncheckedRequest(trace, number, reason) {
  const gaps = trace.unchecked ??= [];
  if (gaps.length < MAX_TRANSACTIONS) gaps.push({number,reason});
  else {
    trace.moreUnchecked = true;
    console.log(`Draft · Unchecked request #${number} (${reason})`);
  }
}

export function recordLocks(trace, sample, number) {
  trace.lockCount = (trace.lockCount ?? 0) + 1;
  if (!sample || sample.version === 1) {
    uncheckedRequest(trace, number ?? trace.lockCount, sample ? "v1" : "unreadable");
    trace.lockSkipped = (trace.lockSkipped ?? 0) + 1;
    if (!sample) trace.locksIncomplete = true;
    else trace.v1Locks = (trace.v1Locks ?? 0) + 1;
    return;
  }
  if (trace.lockCount > MAX_TRANSACTIONS) return;
  const locks = trace.locks ??= new Map();
  locks.set(sample.key, locks.has(sample.key) ? null : sample);
}

const validCommit = value => typeof value === "string" && /^[a-f0-9]{7,12}$/.test(value);

// The PR retains only sorted case digests and one bit per unordered pair, at most 252 bytes.
export function readLockBaseline(raw) {
  const {keys, conflicts, commit} = raw ?? {};
  if (!Array.isArray(keys) || keys.length < 2 || keys.length > MAX_TRANSACTIONS ||
      !keys.every((key,i) => typeof key === "string" && /^[a-f0-9]{24}$/.test(key) && (!i || key > keys[i-1])) ||
      (commit !== undefined && !validCommit(commit))) return;
  const count = pairs(keys.length);
  if (typeof conflicts !== "string" || conflicts.length !== Math.ceil(count/8)*2 || !/^[a-f0-9]+$/.test(conflicts)) return;
  if (count % 8 && parseInt(conflicts.slice(-2),16) >> (count % 8)) return;
  return {keys,conflicts,commit};
}

export function readContention(raw) {
  if (!raw) return;
  const {matched_transactions:n,matched_pairs:total,baseline_conflicts:before,current_conflicts:now,
    new_conflicts:added,removed_conflicts:removed,baseline_commit:commit,example} = raw;
  if (!Number.isInteger(n) || n < 2 || n > MAX_TRANSACTIONS || total !== pairs(n) ||
      ![before,now,added,removed].every(x => Number.isInteger(x) && x >= 0 && x <= total) ||
      added + before > total || removed > before || now !== before + added - removed ||
      (commit !== undefined && !validCommit(commit))) return;
  const result = {matched_transactions:n,matched_pairs:total,baseline_conflicts:before,current_conflicts:now,
    new_conflicts:added,removed_conflicts:removed};
  if (commit) result.baseline_commit = commit;
  if (example !== undefined) {
    if (!added || ![example?.instruction,example?.account].every(x => Number.isInteger(x) && x > 0 && x <= 1232)) return;
    result.example = {instruction:example.instruction,account:example.account};
  }
  return result;
}

function sharedWrite(a,b) {
  for (const [key,position] of a.writes) {
    if (b.accounts.has(key)) return position ?? {};
  }
}

export function compareLocks(trace, previous, eligible, commit) {
  const unchanged = {baseline:previous};
  if (!trace?.locks || !trace.commandOk || !trace.rechecked || trace.partial || trace.locksIncomplete ||
      trace.lockCount > MAX_TRANSACTIONS || trace.overflow || (!previous && !eligible)) return unchanged;
  const keys = previous?.keys ?? [...trace.locks.keys()].filter(key => trace.locks.get(key)).sort();
  const cases = keys.map(key => trace.locks.get(key));
  const matched = cases.filter(Boolean).length;
  if (matched < 2) return unchanged;
  const bits = previous ? Buffer.from(previous.conflicts,"hex") : Buffer.alloc(Math.ceil(pairs(matched)/8));
  let before = 0, now = 0, added = 0, removed = 0, example;
  // Keep the baseline positions even when this run lost a case or ran in a different order.
  for (let i = 1; i < cases.length; i++) {
    if (!cases[i]) continue;
    for (let j = 0; j < i; j++) {
      if (!cases[j]) continue;
      const bit = pairs(i) + j;
      const mask = 1 << (bit % 8);
      const hadConflict = bits[bit >> 3] & mask;
      const conflict = sharedWrite(cases[i],cases[j]) ?? sharedWrite(cases[j],cases[i]);
      if (hadConflict) before++;
      if (conflict) {
        now++;
        if (!previous) bits[bit >> 3] |= mask;
        else if (!hadConflict) {
          added++;
          if (conflict.instruction) example ??= conflict;
        }
      } else if (hadConflict) removed++;
    }
  }
  if (!previous) return {baseline:{keys,conflicts:bits.toString("hex"),commit:commit ?? undefined}};
  return {baseline:previous,contention:{
    matched_transactions:matched,matched_pairs:pairs(matched),baseline_conflicts:before,current_conflicts:now,
    new_conflicts:added,removed_conflicts:removed,baseline_commit:previous.commit,example,
  }};
}
