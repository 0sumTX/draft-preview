import { createHash } from "node:crypto";

const MAX_SAMPLES = 64;

// Signatures precede the message.
// Both shortvec counts here fit in one byte within a 1,232-byte packet.
export function packetMessage({params}) {
  const packet = params?.[0];
  if (params?.[1]?.encoding !== "base64" || typeof packet !== "string" || packet.length > 1644) return;
  const bytes = Buffer.from(packet, "base64");
  if (bytes.length > 1232 || !bytes[0] || bytes[0] >= 128 || bytes.toString("base64") !== packet) return;
  const message = bytes.subarray(1 + bytes[0] * 64);
  const header = message[0] === 128 ? 1 : 0;
  const accounts = message[header + 3];
  if (message[header] !== bytes[0] || !accounts || accounts < bytes[0]) return;
  const hash = header + 4 + accounts * 32;
  if (message.length <= hash + 32) return;
  return {message, header, hash};
}

// Match the entire legacy/v0 message except the recent blockhash.
export function messageKey(call) {
  const decoded = packetMessage(call);
  if (!decoded) return;
  const {message, hash} = decoded;
  return createHash("sha256").update(call.method).update(message.subarray(0, hash))
    .update(message.subarray(hash + 32)).digest("hex").slice(0, 24);
}

export function recordCompute(trace, frame, key) {
  const sample = readSample(frame);
  if (sample && (!trace.peak || sample.cu > trace.peak.cu)) trace.peak = sample;
  if (!key) return;
  const samples = trace.samples ??= new Map();
  // The same message executed twice can see different state. Don't pair it by arrival order.
  if (samples.has(key)) samples.set(key, null);
  else if (samples.size < MAX_SAMPLES) samples.set(key, sample ?? null);
}

function readSample(raw) {
  if (!raw || typeof raw !== "object") return;
  const {name, cu, cpis, cpi_cu, logs, estimated_log_cu} = raw;
  const count = n => Number.isSafeInteger(n) && n >= 0;
  if (name !== undefined && (typeof name !== "string" || !/^[A-Za-z_]\w{0,63}$/.test(name))) return;
  if (![cu, cpis, logs, estimated_log_cu].every(count) || (!logs && estimated_log_cu !== 0) ||
    estimated_log_cu < logs * 100 || estimated_log_cu > cu ||
    (cpi_cu !== null && (!count(cpi_cu) || cpi_cu > cu)) || (!cpis && cpi_cu !== 0)) return;
  return {name, cu, cpis, cpi_cu, logs, estimated_log_cu};
}

const shortCommit = value => typeof value === "string" && /^[a-f0-9]{7,12}$/.test(value) ? value : undefined;

export function readDiagnosis(raw) {
  const current = readSample(raw?.current);
  if (!current) return;
  const baseline = readSample(raw.baseline);
  if (!baseline) return {current};
  return {current, baseline, baseline_commit:shortCommit(raw.baseline_commit), delta_cu:current.cu - baseline.cu};
}

// Comment data can be edited. Never carry arbitrary fields, text or unbounded samples forward.
export function readBaseline(raw) {
  if (!Array.isArray(raw?.samples) || !raw.samples.length || raw.samples.length > MAX_SAMPLES) return;
  const samples = [];
  for (const pair of raw.samples) {
    if (!Array.isArray(pair) || typeof pair[0] !== "string" || !/^[a-f0-9]{24}$/.test(pair[0])) return;
    const sample = readSample(pair[1]);
    if (!sample) return;
    samples.push([pair[0],sample]);
  }
  return {commit:shortCommit(raw.commit), samples};
}

export function diagnose(trace, previous, eligible, commit) {
  if (!trace?.peak || !trace.rechecked || !trace.commandOk || trace.partial) return {baseline:previous};
  const samples = [...(trace.samples ?? [])].filter(([,sample]) => sample);
  const baseline = previous ?? (eligible && samples.length ? {commit, samples} : undefined);
  let diagnosis = {current:trace.peak};
  // Show the largest increase, even when a different instruction still holds the peak.
  for (const [key, before] of previous?.samples ?? []) {
    const current = trace.samples?.get(key);
    if (!current) continue;
    const delta = current.cu - before.cu;
    const best = diagnosis.delta_cu;
    if (best == null || (delta === best && current.cu > diagnosis.current.cu) ||
        (delta > 0 ? delta > best : best <= 0 && delta < best)) {
      diagnosis = {current, baseline:before, baseline_commit:previous.commit, delta_cu:delta};
    }
  }
  return {baseline, diagnosis};
}
