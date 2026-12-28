// Project-specific check for the two fixed-width ReportProcessed layouts in PRs 1505 and 1720.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";

const rust = readFileSync("events.rs", "utf8");
const idl = JSON.parse(readFileSync("keystone_forwarder.json", "utf8"));
const event = (entry) => entry.name === "ReportProcessed";
const fields = idl.types.find(event).type.fields;
const body = rust.match(/#\[event\]\s+pub struct ReportProcessed\s*\{([^}]+)\}/)[1].replace(/\s+/g, " ").trim();
const prefix = "pub state: Pubkey, pub receiver: Pubkey, pub transmission_id: [u8; 32],";
assert([prefix, prefix + " pub result: bool,"].includes(body), "Unexpected Rust layout");
const common = [
  { name: "state", type: "pubkey" }, { name: "receiver", type: "pubkey" },
  { name: "transmission_id", type: { array: ["u8", 32] } },
];
assert.deepEqual(fields, fields.length === 3 ? common : [...common, { name: "result", type: "bool" }]);
assert.equal(idl.events.find(event).discriminator.length, 8);

const base = 8 + 32 + 32 + 32;
const emitted = base + Number(body !== prefix);
const expected = base + Number(fields.length === 4);
const match = emitted === expected;
console.log("ReportProcessed", emitted, "bytes in program layout,", expected, "expected");
writeFileSync(process.env.DRAFT_REPORT_PATH, JSON.stringify({
  schema: "0tx.draft.report.v1",
  suite: "ReportProcessed layout",
  status: match ? "passed" : "failed",
  checks: { passed: Number(match), failed: Number(!match) },
  behavior: match ? { status: "matched" } : {
    status: "failed",
    first_difference: {
      case: "ReportProcessed.result",
      expected: expected + " bytes in the reader schema",
      observed: emitted + " bytes in the program layout",
      impact: "The program and reader disagree on the final result flag.",
    },
  },
}));
