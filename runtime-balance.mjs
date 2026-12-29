import assert from "node:assert/strict";
import fs from "node:fs";
import { resolve } from "node:path";

export function parseBalance(input) {
  assert(typeof input === "string" && /^\d+(?:\.\d{1,9})?$/.test(input),
    "Balance must be a plain SOL amount with at most nine decimal places.");
  const [whole, fraction = ""] = input.split(".");
  const lamports = BigInt(whole + fraction.padEnd(9, "0"));
  assert(lamports > 0n && lamports <= BigInt(Number.MAX_SAFE_INTEGER),
    "Balance must be between 0.000000001 and 9007199.254740991 SOL.");
  return Number(lamports);
}

export function fundingArgs(dir, authority, lamports) {
  if (lamports == null) return ["--mint", authority];
  assert(Number.isSafeInteger(lamports) && lamports > 0, "Balance must be a positive safe integer in lamports.");
  // Keep the validator's default genesis supply on a separate PDA so only the fixture funds the payer.
  const mint = "2iSN7EKR6Sue1Rq1cgEEWQYQd5r13VgJVVvoW6yDaqeN";
  const path = resolve(dir, "payer.json");
  const account = {lamports, data:["","base64"], owner:"11111111111111111111111111111111", executable:false, rentEpoch:0};
  fs.writeFileSync(path, JSON.stringify({pubkey:authority, account}), {flag:"wx", mode:0o600});
  return ["--mint", mint, "--account", authority, path];
}
