import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("./cli.mjs", import.meta.url));
const source = `use anchor_lang::prelude::*;
  // #[event] pub struct Ignored { pub x: bool }
  #[event] pub struct Filled { pub owner: Pubkey, pub lots: u64, }
  #[event] pub struct Batch { pub ids: Vec<[u8; 20]>, pub parent: Option<u32> }
`;
function setup(t) {
  const root = mkdtempSync(join(tmpdir(), "draft-events-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const put = (file, data) => writeFileSync(join(root, file), typeof data === "string" ? data : JSON.stringify(data));
  const idl = {
    events: ["Filled", "Batch"].map(name => ({
      name, discriminator: [...createHash("sha256").update("event:" + name).digest().subarray(0, 8)],
    })),
    types: [
      { name: "Filled", type: { kind: "struct", fields: [{ name: "owner", type: "pubkey" }, { name: "lots", type: "u64" }] } },
      { name: "Batch", type: { kind: "struct", fields: [
        { name: "ids", type: { vec: { array: ["u8", 20] } } }, { name: "parent", type: { option: "u32" } },
      ] } },
    ],
  };
  put("reader.json", idl);
  put("events.rs", source);
  const check = (program = "events.rs", reader = "reader.json") => {
    const result = spawnSync(process.execPath, [cli, "events", program, reader], { cwd: root, encoding: "utf8", env: {} });
    return { code: result.status, text: result.stdout + result.stderr };
  };
  return { root, put, idl, check };
}

test("CLI compares the supplied event definitions and catches a reader-only field without naming it", t => {
  const { put, idl, check } = setup(t);
  assert.equal(check().code, 0);
  idl.types[0].type.fields.push({ name: "finalized", type: "bool" });
  put("reader.json", idl);
  const result = check();
  assert.equal(result.code, 1);
  assert.match(result.text, /Filled.finalized/);
  assert.match(result.text, /48 bytes.*49 bytes/);
  put("events.rs", source.replace("lots: u64, ", "lots: u64, pub finalized: bool, "));
  assert.equal(check().code, 0);
});

test("CLI checks discriminator values and accepts a generated candidate IDL", t => {
  const { put, idl, check } = setup(t);
  put("fresh.json", idl);
  assert.equal(check("fresh.json").code, 0);
  idl.events[0].discriminator[0] ^= 1;
  put("reader.json", idl);
  for (const file of ["events.rs", "fresh.json"]) {
    const result = check(file);
    assert.equal(result.code, 1);
    assert.match(result.text, /Filled.discriminator/);
  }
});

test("unsupported Rust syntax and unavailable inputs are incomplete, never a match", t => {
  const { root, put, check } = setup(t);
  for (const rust of [
    "", "// " + source.replaceAll("\n", " "), "#[cfg(test)] "+source, source.replace("#[event] pub struct Filled", "#[event(discriminator = 6)] pub struct Filled"),
    source.replace("u64", "Amount"), source.replace("u64", "[u64; LIMIT]"), source+" include!(\"other.rs\");",
    source.replace("pub lots", "#[borsh(skip)] pub lots"),
  ]) {
    put("events.rs", rust);
    assert.equal(check().code, 2, rust);
  }
  put("events.rs", source);
  put("invalid.json", "privateFileContent");
  symlinkSync(join(root, "reader.json"), join(root, "alias.json"));
  symlinkSync(cli, join(root, "external.json"));
  for (const file of ["missing.json", "alias.json", "reader.json", "external.json", "invalid.json"]) {
    const result = check(file);
    assert.equal(result.code, 2, file);
    assert.doesNotMatch(result.text, /privateFileContent/);
  }
});
