import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";

const writable = false;
const { DRAFT_RPC_URL, DRAFT_PROGRAM_ID, DRAFT_REPORT_PATH, DRAFT_SO_SHA256 } = process.env;
assert.match(DRAFT_RPC_URL, /^http:\/\/127\.0\.0\.1:\d+$/);
async function rpc(method, params) {
  const response = await fetch(DRAFT_RPC_URL, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const { result, error } = await response.json();
  assert.ifError(error);
  return result;
}

const alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function bytes(address) {
  let n = 0n;
  for (const ch of address) {
    assert(alphabet.includes(ch));
    n = n * 58n + BigInt(alphabet.indexOf(ch));
  }
  return Buffer.from(n.toString(16).padStart(64, "0"), "hex");
}

// Each payer is unique. All ten reads reference the same extra account.
const shared = "p2Yicb86aZig616Eav2VWG9vuXR5mEqhtzshZYBxzsV";
const payers = [
  "5jKh25biPsnrmLWXXuqKNH2Q67j69T4Q7Zew5c8wJKaV",
  "5oEzAP4izB65uRm2yDAEf9oALGwHpWkDfyKb8zBY3euC",
  "5sAHJgXjaUPK3X1YQWV9x2ZvaS9VVaS3ENzFCNE8nzDu",
  "5w5aSyzkAmgYBcG3qop5EuLgpbMhAe7rnneuFkGjYKYc",
  "5zzsbHTkm4ymKhWZH78zXn7T4kZtqhogMCKZK8KLHesK",
  "64vAjavmMNGzTnm4iQTupetDJun6WmVVubzDNWMw2zC2",
  "68qTstPmwfaDbt1a9hnq7XeyZ4zJBqBKU1esRtQXnKWj",
  "6Ckm2BrnXxsSjyG5b17kQQRjoECVrts92RKXVGT8XeqS",
  "6Gg4AVKo8GAft4Wb2JSfhHCW3PQhXxYxapzBYeVjGzA9",
  "6LbMJnnoiZTu29m6Tbmaz9yGHYcuD2En9Eeqc2YL2KUr",
];
await rpc("surfnet_setAccount", [shared, {lamports: 10000000}]);
for (const [i,payer] of payers.entries()) {
  await rpc("surfnet_setAccount", [payer, {lamports: 10000000}]);
  // Unsigned legacy simulation with a single read_byte instruction.
  const tx = Buffer.concat([
    Buffer.of(1), Buffer.alloc(64), Buffer.of(1, 0, writable ? 1 : 2, 3),
    bytes(payer), bytes(shared), bytes(DRAFT_PROGRAM_ID), Buffer.alloc(32),
    Buffer.of(1, 2, 1, 1, 1, i),
  ]);
  const {value} = await rpc("simulateTransaction", [tx.toString("base64"),
    {encoding: "base64", sigVerify: false, replaceRecentBlockhash: true}]);
  assert.equal(value.err, null);
  assert(value.logs.includes("Program log: draft ok len=16 byte=" + (i + 1)));
  console.log("Read", i + 1, "in", value.unitsConsumed, "CU");
}
writeFileSync(DRAFT_REPORT_PATH, JSON.stringify({
  schema: "0tx.draft.report.v1", binary_sha256: DRAFT_SO_SHA256,
  suite: "Hello on Surfpool", status: "passed", checks: {total: 10, passed: 10, failed: 0},
}));
