import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("./cli.mjs",import.meta.url));
function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(),"draft-compat-"));
  t.after(()=>rmSync(cwd,{recursive:true,force:true}));
  const run = (...args) => spawnSync(process.execPath,[cli,"compat",...args],{cwd,encoding:"utf8",env:{PATH:process.env.PATH}});
  const write = (name,contents) => writeFileSync(join(cwd,name),contents);
  return {cwd,run,write,init:()=>execFileSync("git",["init","-q"],{cwd})};
}

test("a fresh checkout gets actionable file and line evidence without executing release scripts", t=>{
  const {init,write,run,cwd}=fixture(t);
  init();
  mkdirSync(join(cwd,".github/workflows"),{recursive:true});
  write(".github/workflows/release.yml","env:\n  SOLANA_VERSION: 'v4.4.2'\nsteps:\n  - run: solana program deploy x.so\n");
  write("release.sh","#!/bin/sh\ntouch SHOULD_NOT_EXIST\nsolana program extend $ID 10000 # private_text\n");
  write("reader.ts","const block = await rpc.getBlock(slot, {\n  maxSupportedTransactionVersion: 1,\n});");
  const {status,stdout,stderr}=run();
  assert.equal(status,0,stderr);
  assert.match(stdout,/release\.yml:2.*4\.4\.2/);
  assert.match(stdout,/release\.sh:3.*solana program extend\nIf ExtendProgram is disabled, this step can fail before the new build is installed\./);
  assert.match(stdout,/reader\.ts:2.*[vV]1/);
  assert.match(stdout,/v2/);
  assert.match(stdout,/rehearse/i);
  assert.match(stdout,/activation unchecked/i);
  assert.doesNotMatch(stdout,/private_text|passed|confirmed failure/i);
  assert.equal(existsSync(join(cwd,"SHOULD_NOT_EXIST")),false);
});

test("the control skips comments, ignored files, links, unrelated versions and runtime expressions",t=>{
  const {init,write,run,cwd}=fixture(t);
  init();
  write(".gitignore","ignored.sh\n");
  write("ignored.sh","solana program extend $ID 1");
  symlinkSync("ignored.sh",join(cwd,"symlink.sh"));
  write("deploy.sh","# solana program extend $ID 1\necho solana program extend\nsolana program deploy new.so");
  write("Anchor.toml",'[toolchain]\nsolana_version = "4.5.2"');
  write("reader.ts","// maxSupportedTransactionVersion: 0\n/*\nmaxSupportedTransactionVersion: 1\n*/\nconst x = {maxSupportedTransactionVersion: 2};\nconst y = {maxSupportedTransactionVersion: 1 + n};");
  write("tool.yml","version: 4.4.2");
  const {status,stdout}=run();
  assert.equal(status,0);
  assert.match(stdout,/No matching risk patterns/);
  assert.doesNotMatch(stdout,/solana program extend|If ExtendProgram is disabled|reader.ts:|compatible|passed|all clear/i);
});

test("local ELF headers are useful even when target is ignored and a bad build is never marked ready",t=>{
  const {init,write,run,cwd}=fixture(t);
  init();
  write(".gitignore","target/\n");
  mkdirSync(join(cwd,"target/deploy"),{recursive:true});
  const elf = Buffer.alloc(64);
  elf.set([127,69,76,70,2,1]);
  elf.writeUInt16LE(263,18);
  write("target/deploy/old.so",elf);
  elf.writeUInt32LE(3,48);
  write("target/deploy/new.so",elf);
  write("target/deploy/invalid.so","bad");
  write("target/deploy/prog-keypair.json","PRIVATE");
  const {stdout}=run();
  assert.match(stdout,/old\.so.*sBPF v0.*--arch v3/);
  assert.match(stdout,/new\.so.*sBPF v3/);
  assert.match(stdout,/invalid\.so.*unknown/i);
  assert.doesNotMatch(stdout,/PRIVATE|keypair|ready to deploy/i);
});

test("a recorded demo works outside Git and never claims to have tested this checkout", t=>{
  const {run}=fixture(t);
  const {stdout,status}=run("--demo");
  assert.equal(status,0);
  assert.match(stdout,/recorded/i);
  assert.match(stdout,/4\.4\.2.*original remains/i);
  assert.match(stdout,/4\.5\.2.*[Ii]nstalled/);
  assert.match(stdout,/New regression/);
  assert.match(stdout,/Existing failure/);
  assert.match(stdout,/Fixed/);
  assert.match(stdout,/52610443317/);
  assert.match(stdout,/activation unchecked/i);
  assert.equal(run("--fake").status,2);
  assert.equal(run("--demo","--extra").status,2);
  assert.match(run().stderr,/compat --demo/);
});

test("configuration pins stay useful without assuming an untested CLI has the same behavior",t=>{
  const {init,write,run,cwd}=fixture(t);
  init();
  mkdirSync(join(cwd,"programs"));
  write("Anchor.toml",'[toolchain]\nsolana_version = "4.3.2"\n');
  write("programs/Anchor.toml",'[toolchain]\nsolana_version = "4.3.2"\n');
  write("ci.yaml","solana-version: '4.3.2'\n");
  write("legacy.sh","export SOLANA_VERSION=v3.1.14\n");
  const {stdout}=run();
  assert.match(stdout,/4\.3\.2.*3 locations/);
  assert.match(stdout,/Anchor.toml:2/);
  assert.match(stdout,/ci.yaml:1/);
  assert.match(stdout,/3\.1\.14.*untested/i);
  assert.doesNotMatch(stdout,/No matching risk|upgrade failed|confirmed regression/i);
});
