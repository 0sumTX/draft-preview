import test from "node:test";
import assert from "node:assert/strict";
import {inspectRust} from "../compat-rust.mjs";

test("classifies rent definitions, formula, and cfg(test) sample", () => {
  const source = `const LAMPORTS_PER_BYTE: u64 = 6960;
const EMPTY_ACCOUNT_RENT_MINIMUM: u64 = 890880;
fn calc(size: u64) -> u64 { let rent = (size + 128) * LAMPORTS_PER_BYTE; rent }
#[cfg(test)]
mod tests { fn helper(size: u64) -> u64 { let rent = (size + 128) * 100; rent } }`;
  const hits = [];
  inspectRust("src/lib.rs", source, (...hit) => hits.push(hit));
  assert.deepEqual(hits, [
    ["rent", "src/lib.rs:1 · 6,960 lamports per byte", false, true],
    ["rent", "src/lib.rs:2 · 890,880 lamports for an empty account", false, true],
    ["rent", "src/lib.rs:3 · 6,960 lamports per byte", false, false],
    ["rent", "src/lib.rs:5 · 100 lamports per byte · test code", true, false],
  ]);
});
