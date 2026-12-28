import assert from "node:assert/strict";
import { test } from "node:test";
import { compareEventLayouts } from "./event-layout.mjs";

const disc = [24, 254, 218, 152, 253, 43, 18, 81]; // Anchor's default for Trade
const field = (name, type) => ({ name, type });
const struct = (name, fields) => ({ name, type: { kind: "struct", fields } });
const trade = (fields, discriminator = disc) => ({
  events: [{ name: "Trade", discriminator }], types: [struct("Trade", fields)],
});
const fields = [field("mint", "pubkey"), field("owner", "pubkey"), field("order_id", { array: ["u8", 32] })];
const program = trade(fields);
const stale = trade([...fields, field("settled", "bool")]);

test("reader trailing field is missing, changing only the reader clears the finding", () => {
  const result = compareEventLayouts(program, stale);
  assert.equal(result.status, "mismatch");
  assert.equal(result.path, "Trade.settled");
  assert.equal(result.program, "absent");
  assert.equal(result.reader, "bool");
  assert.equal(result.programBytes, 104);
  assert.equal(result.readerBytes, 105);
  assert.deepEqual(compareEventLayouts(program, program), { status: "matched", total: 1, compared: 1 });
  const added = compareEventLayouts(stale, program);
  assert.equal(added.status, "mismatch");
  assert.equal(added.reader, "absent");
});

test("compares the actual discriminator, including custom lengths", () => {
  const result = compareEventLayouts(trade(fields, [99, ...disc.slice(1)]), program);
  assert.equal(result.status, "mismatch");
  assert.equal(result.path, "Trade.discriminator");
  assert.notEqual(result.program, result.reader);
  assert.equal(compareEventLayouts(trade(fields, [1]), trade(fields, [1])).status, "matched");
});

test("conflicting legacy and modern program identities cannot establish a comparison", () => {
  const modern = { ...program, address: "11111111111111111111111111111111" };
  const other = { ...program, metadata: { address: "Vote111111111111111111111111111111111111111" } };
  const result = compareEventLayouts(modern, other);
  assert.equal(result.status, "incomplete");
  assert.equal(result.compared, 0);
  assert.match(result.reason, /addresses/);
  assert(!JSON.stringify(result).includes("Vote"));
});

test("a middle insertion or deletion identifies the exact field, including same-type neighbors", () => {
  const more = trade([fields[0], field("authority", "pubkey"), ...fields.slice(1)]);
  for (const [candidate, reader, missing] of [[more, program, "reader"], [program, more, "program"]]) {
    const result = compareEventLayouts(candidate, reader);
    assert.equal(result.status, "mismatch");
    assert.equal(result.path, "Trade.authority");
    assert.equal(result[missing], "absent");
  }
});

test("same width changes in type or field position remain visible", () => {
  const reordered = compareEventLayouts(trade([fields[1], fields[0], fields[2]]), program);
  assert.equal(reordered.status, "mismatch");
  assert.equal(reordered.path, "Trade.mint");
  assert.equal(reordered.readerBytes, reordered.programBytes);
  const signed = compareEventLayouts(trade([field("x", "i64")]), trade([field("x", "u64")]));
  assert.equal(signed.status, "mismatch");
  assert.equal(signed.path, "Trade.x");
  assert.equal(signed.program, "i64");
});

test("name-only changes need review, legacy casing, publicKey and index metadata do not", () => {
  const renamed = trade([field("base", "pubkey"), ...fields.slice(1)]);
  assert.equal(compareEventLayouts(renamed, program).status, "incomplete");
  const legacy = { events: [{ name: "Trade", fields: [
    { name: "mint", type: "publicKey", index: false }, fields[1], field("orderId", fields[2].type),
  ] }] };
  assert.equal(compareEventLayouts(program, legacy).status, "matched");
  assert.equal(compareEventLayouts(legacy, program).status, "matched");
  const renamedEvent = { events: [{ name: "Fill", discriminator: disc }], types: [struct("Fill", fields)] };
  assert.equal(compareEventLayouts(renamedEvent, program).status, "incomplete");
});

test("additional program events are allowed, removing an expected event is a mismatch", () => {
  const more = { events: [{ name: "Fill", discriminator: [1] }, ...program.events],
    types: [struct("Fill", []), ...program.types] };
  assert.deepEqual(compareEventLayouts(more, program), { status: "matched", compared: 1, total: 1 });
  const result = compareEventLayouts(program, more);
  assert.equal(result.status, "mismatch");
  assert.equal(result.path, "Fill");
  assert.equal(result.program, "absent");
  assert.equal(compareEventLayouts({ events: [] }, program).status, "mismatch");
});

test("follows nested structs through vectors, options and arrays without inventing a byte count", () => {
  const nested = (type, count, defined) => ({
    events: program.events,
    types: [struct("Trade", [field("offers", { vec: { option: { defined } } })]),
      struct("Offer", [field("bid", type), field("participants", { vec: { array: ["u8", count] } })])],
  });
  const original = nested("u32", 20, "Offer");
  assert.equal(compareEventLayouts(nested("u32", 20, { name: "Offer" }), original).status, "matched");
  const result = compareEventLayouts(nested("u16", 20, "Offer"), original);
  assert.equal(result.status, "mismatch");
  assert.equal(result.path, "Trade.offers.bid");
  assert.equal(result.readerBytes, undefined);
  assert.equal(result.programBytes, undefined);
  assert.equal(compareEventLayouts(nested("u32", 21, "Offer"), original).status, "mismatch");
});

test("unknown and ambiguous evidence never matches or echoes invalid input", () => {
  const secret = "bad\n::error::not-an-identifier";
  for (const bad of [
    undefined, null, {}, { events: null }, { events: [{ name: "Trade" }], types: program.types },
    { events: program.events }, { ...program, types: [...program.types, ...program.types] },
    { events: [program.events[0], program.events[0]] },
    { events: [...program.events, { name: "Alias", discriminator: disc }] },
    { events: [...program.events, { name: "Alias", discriminator: disc.slice(0, 2) }] },
    { events: [{ name: secret, discriminator: disc }] },
    trade(fields, []), trade(fields, [256]), trade(fields, ["8"]), trade(fields, [1.2]),
    trade([field(secret, "u8")]), trade([fields[0], fields[0]]), trade([field("a", secret)]),
    trade([field("x", { array: ["u8", -1] })]), trade([field("x", { defined: "Unknown" })]),
    trade([field("x", { array: ["u64", Number.MAX_SAFE_INTEGER] })]),
    trade([field("x", { defined: { name: "Trade" } })]), trade([field("x", { vec: "u8", option: "u8" })]),
    { ...program, types: [{ ...program.types[0], generics: [{ kind: "type", name: "T" }] }] },
    { ...program, types: [{ ...program.types[0], generics: {} }] },
    { ...program, events: [{ ...program.events[0], fields: [] }] },
    { ...program, types: [{ ...program.types[0], serialization: "bytemuck" }] },
  ]) {
    for (const result of [compareEventLayouts(program, bad), compareEventLayouts(bad, program)]) {
      assert.equal(result.status, "incomplete", JSON.stringify(bad));
      assert(!JSON.stringify(result).includes("not-an-identifier"));
      assert(result.reason);
    }
  }
  assert.equal(compareEventLayouts(program, { events: [] }).status, "incomplete");
});

test("an unsupported event does not hide a separate known mismatch", () => {
  const withExtra = idl => ({
    events: [{ name: "Extra", discriminator: [4] }, ...idl.events],
    types: [struct("Extra", [field("other", { defined: "Unknown" })]), ...idl.types],
  });
  const result = compareEventLayouts(withExtra(program), withExtra(stale));
  assert.equal(result.status, "mismatch");
  assert.equal(result.path, "Trade.settled");
  assert.equal(result.total, 2);
  assert.equal(result.compared, 1);
});
