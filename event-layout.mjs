import { createHash } from "node:crypto";

// Legacy Anchor IDLs inline the fields but omit the default discriminator.
export function defaultEventDiscriminator(name) {
  return [...createHash("sha256").update("event:" + name).digest().subarray(0, 8)];
}

const widths = {
  bool: 1, u8: 1, i8: 1, u16: 2, i16: 2, u32: 4, i32: 4, f32: 4, u64: 8, i64: 8, f64: 8,
  u128: 16, i128: 16, u256: 32, i256: 32, pubkey: 32, string: null,
};
const validName = name => typeof name === "string" && /^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/.test(name);
const noGenerics = list => list === undefined || (Array.isArray(list) && !list.length);
const unsupported = "Missing, ambiguous or unsupported Anchor event metadata.";

function requireLayout(ok) {
  if (!ok) throw new Error(unsupported);
}

function index(items, limit) {
  requireLayout(Array.isArray(items) && items.length <= limit);
  const result = new Map();
  for (const item of items) {
    requireLayout(validName(item?.name) && !result.has(item.name));
    result.set(item.name, item);
  }
  return result;
}

function schema(idl) {
  const events = index(idl.events, 256);
  const types = index(idl.types === undefined ? [] : idl.types, 2048);
  const tags = new Map();
  for (const [name, event] of events) {
    const bytes = event.discriminator === undefined && Array.isArray(event.fields)
      ? defaultEventDiscriminator(name) : event.discriminator;
    requireLayout(Array.isArray(bytes) && bytes.length > 0 && bytes.length <= 32 &&
      bytes.every(n => Number.isInteger(n) && n >= 0 && n <= 255));
    tags.set(name, "0x" + Buffer.from(bytes).toString("hex"));
  }
  // A shorter discriminator that prefixes another one makes routing ambiguous.
  const sorted = [...tags.values()].sort();
  requireLayout(sorted.every((tag, i) => !i || !tag.startsWith(sorted[i - 1])));

  // Bound reference expansion, including cyclic aliases and branching structs.
  let budget = 8192;
  function type(t, depth) {
    requireLayout(--budget >= 0 && depth <= 16);
    if (t === "publicKey") t = "pubkey";
    if (t === "bytes") t = { vec: "u8" };
    if (typeof t === "string") {
      requireLayout(Object.hasOwn(widths, t));
      return { label: t, bytes: widths[t] };
    }
    requireLayout(t && typeof t === "object" && !Array.isArray(t) && Object.keys(t).length === 1);
    if (t.defined) {
      const ref = t.defined;
      const def = types.get(typeof ref === "string" ? ref : ref.name);
      requireLayout(def && noGenerics(ref.generics) && noGenerics(def.generics) &&
        (def.serialization === undefined || def.serialization === "borsh"));
      if (def.type.kind === "type") return type(def.type.alias, depth + 1);
      if (def.type.kind === "alias") return type(def.type.value, depth + 1);
      requireLayout(def.type.kind === "struct");
      return struct(def.type.fields, depth + 1);
    }
    if (t.array) {
      requireLayout(Array.isArray(t.array) && t.array.length === 2);
      const [item, count] = t.array;
      requireLayout(Number.isSafeInteger(count) && count > 0);
      const inner = type(item, depth + 1);
      const bytes = inner.bytes === null ? null : inner.bytes * count;
      requireLayout(bytes === null || Number.isSafeInteger(bytes));
      return { ...inner, bytes, label: inner.label + "[" + count + "]" };
    }
    const kind = Object.keys(t)[0];
    requireLayout(kind === "vec" || kind === "option");
    const inner = type(t[kind], depth + 1);
    return { ...inner, bytes: null, label: kind + "(" + inner.label + ")" };
  }

  function struct(fields, depth) {
    const names = new Set();
    let bytes = 0;
    requireLayout(Array.isArray(fields) && fields.length <= 256);
    const children = fields.map(({ name, type: t }) => {
      // Anchor's legacy lowerCamelCase maps to snake_case in modern IDLs.
      requireLayout(validName(name));
      const key = name.replace(/_([a-z])/g, (_, c) => c.toUpperCase());
      requireLayout(!names.has(key));
      names.add(key);
      const field = type(t, depth);
      requireLayout(field.label.length <= 100);
      bytes = bytes === null || field.bytes === null ? null : bytes + field.bytes;
      requireLayout(bytes === null || Number.isSafeInteger(bytes));
      return { name, key, ...field };
    });
    return { label: "struct", children, bytes };
  }

  function layout(name) {
    const event = events.get(name);
    requireLayout(event.fields === undefined || !types.has(name));
    const result = event.fields === undefined ? type({ defined: name }, 0) : struct(event.fields, 0);
    requireLayout(result.label === "struct");
    if (result.bytes !== null) {
      result.bytes += (tags.get(name).length - 2) / 2;
      requireLayout(Number.isSafeInteger(result.bytes));
    }
    return result;
  }
  return { tags, layout };
}

function difference(program, reader, parent) {
  let rename;
  for (let i = 0; i < Math.max(program.length, reader.length); i++) {
    let p = program[i], r = reader[i];
    // Report a missing field before describing the shift of all its neighbors.
    if (p && r && p.key !== r.key) {
      if (program.length > reader.length && !reader.some(f => f.key === p.key)) r = undefined;
      else if (reader.length > program.length && !program.some(f => f.key === r.key)) p = undefined;
    }
    const path = parent + "." + (r ?? p).name;
    requireLayout(path.length <= 180);
    if (!p || !r) return { path, program: p?.label ?? "absent", reader: r?.label ?? "absent",
      reason: p ? `The program declares an extra field of type ${p.label}.` : `The reader expects a ${r.label} field missing from the program.` };
    if (p.key !== r.key) {
      const position = program.findIndex(f => f.key === r.key);
      if (position >= 0) return { path, reader: "field " + (i + 1), program: "field " + (position + 1),
        reason: "The field position changed." };
      rename ??= { status: "incomplete", path, program: p.name, reader: r.name,
        reason: "Field names differ. The layout alone cannot establish their meaning." };
    }
    if (p.label !== r.label) return { path, program: p.label, reader: r.label, reason: "The field type changed." };
    if (p.children) {
      const nested = difference(p.children, r.children, path);
      if (nested && !nested.status) return nested;
      rename ??= nested;
    }
  }
  return rename;
}

/** Compare the reader's declared events only. No runtime decoding or deployment claims. */
export function compareEventLayouts(programIdl, readerIdl) {
  const count = { compared: 0, total: 0 };
  let program, reader;
  try {
    reader = schema(readerIdl);
    count.total = reader.tags.size;
    requireLayout(count.total > 0);
    program = schema(programIdl);
    const addresses = [programIdl, readerIdl].flatMap(idl => [idl.address, idl.metadata?.address])
      .filter(address => address !== undefined);
    requireLayout(addresses.every(a => typeof a === "string" && a.length > 0));
    if (new Set(addresses).size > 1) return { status: "incomplete", ...count, reason: "IDL program addresses differ." };
  } catch {
    return { status: "incomplete", ...count, reason: unsupported };
  }
  let mismatch, incomplete;
  for (const [name, tag] of reader.tags) {
    try {
      const r = reader.layout(name);
      const candidate = program.tags.get(name);
      if (candidate === undefined && [...program.tags.values()].includes(tag)) {
        incomplete ??= { path: name, reason: "The event discriminator now identifies a different event name." };
        continue;
      }
      if (candidate !== tag) {
        mismatch ??= candidate === undefined
          ? { path: name, reader: "present", program: "absent", reason: "The supplied program schema omits this event." }
          : { path: name + ".discriminator", program: candidate, reader: tag, reason: "Event discriminator bytes differ." };
      } else {
        const p = program.layout(name);
        const diff = difference(p.children, r.children, name);
        if (diff?.status === "incomplete") {
          incomplete ??= diff;
          continue;
        }
        if (diff) mismatch ??= p.bytes === null || r.bytes === null ? diff
          : { ...diff, programBytes: p.bytes, readerBytes: r.bytes };
      }
      count.compared++;
    } catch {
      incomplete ??= { path: name, reason: unsupported };
    }
  }
  if (mismatch) return { status: "mismatch", ...count, ...mismatch };
  if (incomplete) return { status: "incomplete", ...count, ...incomplete };
  return { status: "matched", ...count };
}
