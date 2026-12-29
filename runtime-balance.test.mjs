import assert from "node:assert/strict";
import fs from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { fundingArgs, parseBalance } from "./runtime-balance.mjs";

test("SOL amounts convert to exact safe integer lamports", () => {
  assert.equal(parseBalance("3"), 3_000_000_000);
  assert.equal(parseBalance("4.30216088"), 4_302_160_880);
  assert.equal(parseBalance("0.000000001"), 1);
  assert.equal(parseBalance("9007199.254740991"), Number.MAX_SAFE_INTEGER);
});

test("invalid, fractional-lamport and unsafe balances never round into a valid fixture", () => {
  for (const input of [undefined, 1, "", " 1", "1\n", ".5", "1.", "+1", "-1", "0", "0.0", "1e2",
    "1.0000000001", "9007199.254740992", "10000000"]) {
    assert.throws(() => parseBalance(input), /balance/i);
  }
});

test("the default payer still receives the genesis mint without creating a fixture", t => {
  const write = t.mock.method(fs, "writeFileSync", () => {});
  assert.deepEqual(fundingArgs("local", "payer"), ["--mint", "payer"]);
  assert.deepEqual(fundingArgs("local", "payer", null), ["--mint", "payer"]);
  assert.equal(write.mock.callCount(), 0);
});

test("invalid lamport counts cannot create a genesis account", t => {
  const write = t.mock.method(fs, "writeFileSync", () => {});
  for (const amount of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => fundingArgs("local", "payer", amount), /balance/i);
  }
  assert.equal(write.mock.callCount(), 0);
});

test("a constrained local payer gets a private account and no genesis mint", t => {
  const write = t.mock.method(fs, "writeFileSync", () => {});
  const [mint, recipient, account, payer, path] = fundingArgs("local", "payer", 3_000_000_001);
  assert.equal(recipient, "2iSN7EKR6Sue1Rq1cgEEWQYQd5r13VgJVVvoW6yDaqeN");
  assert.deepEqual([mint, account, payer, path], ["--mint", "--account", "payer", resolve("local", "payer.json")]);
  assert.equal(write.mock.callCount(), 1);
  const [destination, json, options] = write.mock.calls[0].arguments;
  assert.equal(destination, path);
  assert.deepEqual(options, {flag:"wx", mode:0o600});
  assert.deepEqual(JSON.parse(json), {pubkey:payer, account:{
    lamports:3_000_000_001, data:["","base64"], owner:"11111111111111111111111111111111", executable:false, rentEpoch:0,
  }});
});
