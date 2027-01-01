import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("./cli.mjs",import.meta.url));
const check = "npx @0tx/cli preflight";
function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(),"draft-compat-"));
  t.after(()=>rmSync(cwd,{recursive:true,force:true}));
  const run = (...args) => spawnSync(process.execPath,[cli,"preflight",...args],{cwd,encoding:"utf8",env:{PATH:process.env.PATH}});
  const write = (name,contents) => writeFileSync(join(cwd,name),contents);
  return {cwd,run,write,init:()=>execFileSync("git",["init","-q"],{cwd})};
}

test("0tx preflight keeps the existing compat command working", t=>{
  const {cwd,run,write,init}=fixture(t);
  init();
  write("release.sh","solana -um program extend Program 10");
  for (const args of [[],["--demo"]]) {
    const legacy=execFileSync(process.execPath,[cli,"compat",...args],{cwd,encoding:"utf8"});
    const current=run(...args);
    assert.equal(current.status,0,current.stderr);
    assert.equal(current.stdout,legacy);
  }
  const pkg=JSON.parse(readFileSync(new URL("package.json",import.meta.url)));
  assert.equal(pkg.name,"@0tx/cli");
  for (const alias of ["0tx","draft-preview","0tx-draft"]) assert.equal(pkg.bin[alias],"./cli.mjs");
});

test("the docs, help and first run agree on the public commands",t=>{
  for (const file of ["README.md","GUIDE.md","SKILL.md","compat.mjs","cli.mjs"]) {
    const text = readFileSync(new URL(file,import.meta.url),"utf8");
    assert.doesNotMatch(text,/(?:#|@)test\/runtime-|test branch/i,file);
    if (file.endsWith(".md")) {
      assert.doesNotMatch(text,/npx (?:--yes|-y) @0tx\/cli\b/,file);
      assert.ok(text.includes(check),file);
      assert.doesNotMatch(text,/npx (?:--yes )?github:0sumTX\/draft-preview/,file);
    }
  }
  const {init,run}=fixture(t);
  const help=run("--help");
  assert.equal(help.status,0);
  assert.ok(help.stdout.includes(check));
  assert.ok(help.stdout.includes(check+" --demo"));
  const demo=run("--demo");
  assert.ok(demo.stdout.trimEnd().endsWith(check));
  assert.match(demo.stdout,/test program/i);
  assert.match(demo.stdout,/ExtendProgram allowed.*disabled/i);
  const outside=run();
  assert.equal(outside.status,2);
  assert.ok(outside.stderr.includes(check+" --demo"));
  init();
  assert.ok(run().stdout.trimEnd().endsWith(check+" --demo"));
});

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
  assert.match(stdout,/release\.sh:3.*solana program extend\n  If ExtendProgram is disabled, this step can fail before the new build is installed\./);
  assert.match(stdout,/reader\.ts:2.*[vV]1/);
  assert.match(stdout,/v2/);
  assert.match(stdout,/rehearse/i);
  assert.match(stdout,/No live cluster check/i);
  assert.doesNotMatch(stdout,/private_text|passed|confirmed failure/i);
  assert.equal(existsSync(join(cwd,"SHOULD_NOT_EXIST")),false);
});

test("a v0 RPC limit flags a v1 read failure without claiming a transaction failed",t=>{
  const {init,write,run}=fixture(t);
  init();
  write("viewer.ts", 'rpc("getTransaction", [sig, {\n  maxSupportedTransactionVersion: 0,\n}]);');
  const {status,stdout}=run();
  assert.equal(status,0);
  assert.match(stdout,/v1.*SIMD-0385/);
  assert.match(stdout,/viewer\.ts:2 · RPC limit v0/);
  assert.match(stdout,/-32015/);
  assert.match(stdout,/maxSupportedTransactionVersion: 1/);
  assert.doesNotMatch(stdout,/SIMD-0759|No matching|transaction failed|confirmed failure/i);
});

test("the preview viewer's String.raw browser script reports its RPC limit on the original line",t=>{
  const {init,write,run}=fixture(t);
  init();
  for (const version of [0,1]) {
    write("preview.ts",[
      'const previewClient = (swap: boolean) => String.raw`',
      '(async () => {',
      '` + IDL_CODEC_BROWSER_JS + String.raw`',
      '  const example = "rpc.getBlock(slot, {maxSupportedTransactionVersion: 0})";',
      '  const tx = await rpcCall("getTransaction", [sig, { encoding: "jsonParsed", maxSupportedTransactionVersion: '+version+', commitment: "confirmed" }]);',
      '  ${swap ? SWAP_JS : ""}',
      '})();',
      '`;',
    ].join("\n"));
    const {status,stdout,stderr}=run();
    assert.equal(status,0,stderr);
    assert.deepEqual(stdout.match(/preview\.ts:\d+ · RPC limit v\d+/g),["preview.ts:5 · RPC limit v"+version]);
  }
});

test("Kit import aliases and local constants count, unrelated names and shadowed values do not",t=>{
  const {init,write,run}=fixture(t);
  init();
  write("send.tsx",[
    'import { createTransactionMessage as build } from "@solana/kit";',
    'const version = 0 as const;',
    'const ui = <span>createTransactionMessage</span>;',
    'build({ feePayer, version });',
    'function local(version: number) { build({version}); }',
    'function cb(build: any) { build({ version: 0 }); }',
    'function createTransactionMessage(x: unknown) { return x; }',
    'createTransactionMessage({version: 0});',
    'build({version, ...overrides});',
    'build({version: 1});',
    'build({version: getVersion()});',
    'const make = build; make({ version: 0 });',
    'const local = createTransactionMessage; local({ version: 0 });',
    'build({version: 0n});',
    'build({version: BigInt(0)});',
  ].join("\n"));
  write("other.ts",'import {createTransactionMessage} from "unrelated"; createTransactionMessage({version:0});');
  write("web3.js",'import { MessageV0 as Legacy } from "@solana/web3.js"; Legacy.compile(options);');
  write("kit.mjs",'const {createTransactionMessage: make} = await import("@solana/kit"); make({version: 0});');
  const {status,stdout,stderr}=run();
  assert.equal(status,0,stderr);
  assert.deepEqual(stdout.match(/send\.tsx:\d+/g),["send.tsx:4","send.tsx:12"]);
  assert.match(stdout,/web3\.js:1 · MessageV0\.compile/);
  assert.match(stdout,/kit\.mjs:1 · createTransactionMessage/);
  assert.doesNotMatch(stdout,/other\.ts:|Partial/);
});

test("transaction sizing, construction and defaults are not block or transaction reads",t=>{
  const {init,write,run}=fixture(t);
  init();
  write("builder.ts",[
    'merged.txnSize({maxSupportedTransactionVersion: 0});',
    'await builder.build({maxSupportedTransactionVersion: 0});',
    'const defaults = {defaultBuildOption: {maxSupportedTransactionVersion: 0}};',
    'const unrelated = {maxSupportedTransactionVersion: 1};',
    'builder.compileToV0Message();',
    'unknownWrapper({maxSupportedTransactionVersion: 0});',
    'console.log("getBlock", {maxSupportedTransactionVersion: 1});',
  ].join("\n"));
  const {stdout}=run();
  assert.doesNotMatch(stdout,/RPC limit|SIMD-0385|SIMD-0759|-32015|Partial/);
  assert.match(stdout,/builder\.ts:5 · compileToV0Message/);
});

test("reader options follow the actual argument, lexical scope and raw RPC params",t=>{
  const {init,write,run}=fixture(t);
  init();
  write("mixed.ts",[
    'const cap = 0, opts = {maxSupportedTransactionVersion: cap};',
    'builder.build(opts);',
    'function read() { const cap = 1; rpc?.getBlock?.(slot, opts); }',
    'rpc.getParsedTransaction(sig, opts);',
    'rpc("getTransaction", [sig, {maxSupportedTransactionVersion: 1}]);',
    'const body = {method:"getBlock", params:[slot,{maxSupportedTransactionVersion: 0}]};',
    'rpc.getBlock(slot, {custom:{maxSupportedTransactionVersion: 1}});',
    'rpc.getBalance(account, {maxSupportedTransactionVersion: 0});',
    'const send = {method:"sendTransaction", params:[tx,{maxSupportedTransactionVersion: 0}]};',
  ].join("\n"));
  const {stdout}=run();
  assert.deepEqual(stdout.match(/mixed\.ts:\d+ · RPC limit v\d/g),[
    "mixed.ts:1 · RPC limit v0","mixed.ts:6 · RPC limit v0","mixed.ts:5 · RPC limit v1",
  ]);
});

test("RPC limits follow local constants and exclude types, prose, comments and overridden properties",t=>{
  const {init,write,run}=fixture(t);
  init();
  write("reader.ts",[
    'const doc = `',
    'rpc.getBlock(slot, {maxSupportedTransactionVersion: 0});',
    '`;',
    'type Limit = { maxSupportedTransactionVersion: 1 };',
    'const maxSupportedTransactionVersion = 0 as const;',
    'rpc.getBlock(slot, {maxSupportedTransactionVersion});',
    'rpc.getBlock(slot, {maxSupportedTransactionVersion: 1 as const});',
    'rpc.getBlock(slot, {maxSupportedTransactionVersion: 0, ...config});',
    'rpc.getBlock(slot, {maxSupportedTransactionVersion: n});',
    'rpc.getBlock(slot, {maxSupportedTransactionVersion: 0, maxSupportedTransactionVersion: 2});',
    'const quoted = /maxSupportedTransactionVersion: 1/;',
    'rpc.getBlock(slot, {maxSupportedTransactionVersion: 1n});',
    '/* {maxSupportedTransactionVersion: 0} */',
  ].join("\n"));
  const {stdout}=run();
  assert.deepEqual(stdout.match(/reader\.ts:\d+ · RPC limit v\d/g),["reader.ts:6 · RPC limit v0","reader.ts:7 · RPC limit v1"]);
  assert.doesNotMatch(stdout,/Partial/);
});

test("rent resolves static factors across lines and preserves units without guessing dynamic quotes",t=>{
  const {init,write,run}=fixture(t);
  init();
  write("estimate.ts",[
    'const RATE = 3_480n;',
    'const LAMPORTS_PER_BYTE_YEAR = RATE as const;',
    'const rentPerByte = (RATE * 2n);',
    'const estimatedRent =',
    '  rentPerByte * (size + 128n);',
    'const current = (size + 128n) * RATE;',
    'const actualRent = await rpc.getMinimumBalanceForRentExemption(size);',
    'function estimate(RATE: bigint) { const rentPerByte = RATE; }',
    'let dynamic = 6960; const fallbackRentPerByte = dynamic;',
    'const rent = (size - 128) * 6960;',
  ].join("\n"));
  const {stdout}=run();
  assert.match(stdout,/estimate\.ts:2 · 3,480 lamports per byte per year/);
  assert.match(stdout,/estimate\.ts:3 · 6,960 lamports per byte\n/);
  assert.match(stdout,/estimate\.ts:4 · 6,960 lamports per byte\n/);
  assert.doesNotMatch(stdout,/estimate\.ts:(?:1|[5-9]|10)\b|Partial/);
});

test("test and fixture matches are labelled and never displace a source finding",t=>{
  const {cwd,init,write,run}=fixture(t);
  init();
  mkdirSync(join(cwd,"fixtures"));
  const call="createTransactionMessage({version:0});\n";
  write("a.test.ts",call.repeat(8));
  write("fixtures/f.ts","rpc.getTransaction(sig, {maxSupportedTransactionVersion:0});");
  write("z.ts",call);
  const {stdout}=run();
  assert.match(stdout,/z\.ts:1 · createTransactionMessage\n[\s\S]*a\.test\.ts:1 · createTransactionMessage · test file/);
  assert.match(stdout,/fixtures\/f\.ts:1 · RPC limit v0 .* · fixture/);
  assert.match(stdout,/Additional matches omitted/);
});

test("unparseable code leaves partial coverage without executing or leaking source",t=>{
  const {cwd,init,write,run}=fixture(t);
  init();
  write("bad.ts",'const PRIVATE_DATA = ; createTransactionMessage({version:0});');
  write("ok.cjs",'require("node:fs").writeFileSync("ran","1"); const {createTransactionMessage: build} = require("@solana/kit"); build({version:0});');
  const {status,stdout,stderr}=run();
  assert.equal(status,0,stderr);
  assert.match(stdout,/Partial · 1 skipped/);
  assert.match(stdout,/ok\.cjs:1 · createTransactionMessage/);
  assert.doesNotMatch(stdout+stderr,/PRIVATE_DATA|bad\.ts:|No matching/);
  assert.equal(existsSync(join(cwd,"ran")),false);
});

test("non-JS templates and interpolation values never become literal RPC limits",t=>{
  const {init,write,run}=fixture(t);
  init();
  write("client.ts",[
    'const helper = String.raw`mod observer { use std::thread::current; let rent = Rent::get(); }`;',
    'const client = String.raw`',
    '  rpc.getBlock(slot, {maxSupportedTransactionVersion: ${version}});',
    '  rpc.getBlock(slot, {maxSupportedTransactionVersion: 1});',
    '`;',
    'rpc.getBlock(slot, {maxSupportedTransactionVersion: 0});',
  ].join("\n"));
  const {stdout}=run();
  assert.match(stdout,/client\.ts:4 · RPC limit v1 .* · embedded JS/);
  assert.match(stdout,/client\.ts:6 · RPC limit v0/);
  assert.doesNotMatch(stdout,/Partial|client\.ts:3/);
});

test("rent calculations follow local units, respect shadowing and skip live quotes",t=>{
  const {init,write,run}=fixture(t);
  init();
  write("rates.cts",[
    'const RATE = 3480n;',
    'const lamportsPerByteYear = RATE;',
    'const EXEMPT_YEARS = 2n;',
    'const reserveRent = (128n + size) * (lamportsPerByteYear * EXEMPT_YEARS);',
    'const current = (128n + size) * 6000n;',
    'const retrievedRentPerByte = rpc.getMinimumBalanceForRentExemption(6960);',
    'const block = () => {const RATE = rpc.getQuote(); const rentPerByte = RATE;};',
    'const config = {}; config.rentPerByte = 2575;',
  ].join("\n"));
  const {stdout}=run();
  assert.match(stdout,/rates\.cts:2 · 3,480 lamports per byte per year/);
  assert.match(stdout,/rates\.cts:4 · 6,960 lamports per byte/);
  assert.match(stdout,/rates\.cts:8 · 2,575 lamports per byte/);
  assert.doesNotMatch(stdout,/rates\.cts:[3567]|Partial/);
});

test("v1 limits get a separate v2 advisory and cannot crowd out a v0 match",t=>{
  const {init,write,run}=fixture(t);
  init();
  write("batch.js",'rpc.getBlock(slot, {"maxSupportedTransactionVersion": 1});\n'.repeat(9));
  const {stdout}=run();
  assert.match(stdout,/v2.*SIMD-0759/);
  assert.match(stdout,/Additional matches omitted/);
  assert.doesNotMatch(stdout,/SIMD-0385|-32015|No matching/);
  write("viewer.ts","const config = {maxSupportedTransactionVersion: 0}; rpc.getTransaction(sig, config);");
  const mixed=run().stdout;
  assert.match(mixed,/SIMD-0385[\s\S]*viewer\.ts:1[\s\S]*SIMD-0759[\s\S]*batch\.js:1/);
  assert.equal(mixed.match(/viewer\.ts:1/g)?.length,1);
});

test("reader hints skip quoted examples and trailing comments but keep real options on the same line",t=>{
  const {init,write,run}=fixture(t);
  init();
  write("examples.ts",[
    'const sample = "reader({maxSupportedTransactionVersion: 0})";',
    "const sample2 = '{\"maxSupportedTransactionVersion\": 1}';",
    'const sample3 = `{maxSupportedTransactionVersion: 0}`;',
    'const example = {}; // example({maxSupportedTransactionVersion: 1})',
    'rpc("getTransaction", {maxSupportedTransactionVersion: 1}); rpc("getBlock", {"maxSupportedTransactionVersion": 0});',
  ].join("\n"));
  const {stdout}=run();
  assert.doesNotMatch(stdout,/examples\.ts:[1-4]/);
  assert.match(stdout,/examples\.ts:5 · RPC limit v0/);
  assert.match(stdout,/examples\.ts:5 · RPC limit v1/);
});

test("fixed rent rates retain their units and point to a cluster quote, not a replacement constant",t=>{
  const {init,write,run}=fixture(t);
  init();
  write("reserve.ts",[
    "const RENT_LAMPORTS_PER_BYTE = 6960n;",
    "const LAMPORTS_PER_BYTE_YEAR = 3_480n;",
    "const currentRentPerByte: number = 2575; // private_example",
    "const rent = (size + 128) * 6_960n;",
    "const rentPerByte = BigInt(6_333);",
  ].join("\n"));
  write("quote.rs","pub const LAMPORTS_PER_BYTE: u64 = 5_080;");
  const {stdout,status}=run();
  assert.equal(status,0);
  assert.match(stdout,/SIMD-0437/);
  assert.match(stdout,/reserve\.ts:1 · 6,960 lamports per byte/);
  assert.match(stdout,/reserve\.ts:2 · 3,480 lamports per byte per year/);
  assert.match(stdout,/reserve\.ts:3 · 2,575 lamports per byte/);
  assert.match(stdout,/reserve\.ts:4 · 6,960 lamports per byte/);
  assert.match(stdout,/reserve\.ts:5 · 6,333 lamports per byte/);
  assert.match(stdout,/quote\.rs:1 · 5,080 lamports per byte/);
  assert.match(stdout,/getMinimumBalanceForRentExemption/);
  assert.doesNotMatch(stdout,/private_example|No matching|overcharged|SIMD-0741/i);
});

test("rent math recognizes either factor order and ignores unrelated byte counts",t=>{
  const {init,write,run}=fixture(t);
  init();
  write("rent.rs",[
    "let min_rent = 6_960u64 * (128 + space);",
    "let current = (space + 128) * 2000;",
    "let payment_per_byte = 6960;",
    "let rent = (space - 128) * 6960;",
    "let rent = (space + 128) * price;",
    "let rent = rpc.minimum_balance_for_rent_exemption(128) * 1000;",
  ].join("\n"));
  const {stdout}=run();
  assert.match(stdout,/rent\.rs:1 · 6,960 lamports per byte/);
  assert.doesNotMatch(stdout,/rent\.rs:[2-6]/);
});

test("v0 construction is a proposal advisory for Kit, web3.js and Rust with no activation claim",t=>{
  const {init,write,run}=fixture(t);
  init();
  write("send.ts",[
    "const tx = createTransactionMessage({ version: 0 });",
    "const other = kit.createTransactionMessage(",
    "  { 'version': 0, }",
    ");",
    "message.compileToV0Message([private_table]);",
    "web3.MessageV0.compile(opts);",
    "createTransactionMessage({version: 0 as const});",
  ].join("\n"));
  write("send.rs","let m = solana_message::v0::Message::try_compile(&payer, ixs, tables, hash)?;\nMessageV0::try_compile(x);");
  const {stdout,status}=run();
  assert.equal(status,0);
  assert.match(stdout,/v0.*SIMD-0741.*Proposed/);
  for(const at of ["send.ts:1","send.ts:2","send.ts:5","send.ts:6","send.ts:7","send.rs:1","send.rs:2"]) assert.ok(stdout.includes(at+" · "),at);
  assert.match(stdout,/v1/);
  assert.match(stdout,/historical v0/i);
  assert.doesNotMatch(stdout,/private_table|No matching|SIMD-0385|SIMD-0437|activation confirmed|will fail/i);
});

test("dynamic rent, unrelated constants, historical decoding and non-v0 sends stay quiet",t=>{
  const {init,write,run}=fixture(t);
  init();
  write("safe.ts",[
    "const rent = await rpc.getMinimumBalanceForRentExemption(6960);",
    "const RENT_LAMPORTS_PER_BYTE = config.rate;",
    "const port = 6960; const count = 2575; const limit = 3480;",
    "const price = 6960 * qty; const order = { version: 0 };",
    "createTransactionMessage({version: 1}); createTransactionMessage({version: 'legacy'});",
    "createTransactionMessage({version: 0 + n});",
    "VersionedTransaction.deserialize(raw);",
    "const example = 'createTransactionMessage({version: 0})';",
    "const text = 'const RENT_PER_BYTE = 6960;';",
    "// message.compileToV0Message();",
    "/* ignored",
    "const RENT_LAMPORTS_PER_BYTE = 6960n;",
    "*/",
  ].join("\n"));
  write("safe.rs","let rent = Rent::get()?.minimum_balance(6960);\nmatch tx { VersionedMessage::V0(m) => read(m), _ => () }");
  assert.match(run().stdout,/No matching risk patterns/);
  write("history.js","rpc.getTransaction(sig, {maxSupportedTransactionVersion: 0});");
  const {stdout}=run();
  assert.match(stdout,/SIMD-0385/);
  assert.doesNotMatch(stdout,/SIMD-0437|SIMD-0741/);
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

test("Solana global options keep the command location and never print argument values",t=>{
  const {init,write,run}=fixture(t);
  init();
  write("release.sh",[
    'solana -u mainnet program extend "$ID" 10000',
    'solana --url mainnet-beta program extend "$ID" 10000',
    'solana -v --url="https://private.invalid" -k "private path" program extend "$ID" 10000',
    'solana -C private.yml program --commitment finalized extend "$ID" 10000',
    'solana --url "$RPC" \\',
    '  program extend "$ID" 10000',
  ].join("\n"));
  write("release.yml",'- run: solana --url ${{ secrets.PRIVATE_RPC }} program extend $ID 10000');
  write("Makefile","\t@solana -u=devnet program extend $(ID) 10000");
  const {status,stdout}=run();
  assert.equal(status,0);
  for(const at of ["release.sh:1","release.sh:2","release.sh:3","release.sh:4","release.sh:5","release.yml:1","Makefile:1"]) {
    assert.ok(stdout.includes(at+" · solana program extend"),at);
  }
  assert.equal(stdout.match(/If ExtendProgram is disabled/g)?.length,1);
  assert.doesNotMatch(stdout.replace("Mainnet + devnet snapshot",""),/private|mainnet|devnet|\$RPC|No matching/i);
});

test("compact cluster flags and full RPC URLs are recognized without echoing endpoints",t=>{
  const {init,write,run}=fixture(t);
  init();
  const options = ["-um","-u https://private.invalid/rpc?key=hidden_value","-uhttps://private.invalid",
    '--url="https://private.invalid/?a=1&b=2"', "--url https://private.invalid", "-kprivate.json -Cprivate.yml -u m"];
  write("deploy.sh",options.map(flags=>"solana "+flags+" program extend $ID 50000").join("\n"));
  const {stdout}=run();
  for (let i=1;i<=options.length;i++) assert.ok(stdout.includes("deploy.sh:"+i+" · solana program extend"));
  assert.doesNotMatch(stdout,/private|hidden_value|\$ID|50000/i);
});

test("an ordinary deploy points to the release job without implying a failure or a particular CLI",t=>{
  const {init,write,run}=fixture(t);
  init();
  write("release.yml",'- run: solana --url="$RPC" program deploy app.so --no-auto-extend');
  const {stdout}=run();
  assert.match(stdout,/release\.yml:1 · solana program deploy/);
  assert.match(stdout,/solana --version.*release job/);
  assert.match(stdout,/No matching risk patterns.*Runtime compatibility remains untested/);
  assert.doesNotMatch(stdout,/If ExtendProgram is disabled|4\.4\.2|app\.so|\$RPC/);
});

test("unrelated commands and comments stay quiet and a no-match review offers a runnable example",t=>{
  const {init,write,run}=fixture(t);
  init();
  write("release.sh",[
    "# solana -u mainnet program extend",
    "echo solana --url devnet program extend",
    "solana --url devnet balance # program extend",
    "solana --url devnet && echo program extend",
    "solana --url devnet program extended",
    "solana --help program extend",
    "solana -um program extend --help",
    "solana program deploy -h",
    "solana -u program extend",
    "solana --url 'program extend' config get",
    "solana program show",
  ].join("\n"));
  const {status,stdout}=run();
  assert.equal(status,0);
  assert.match(stdout,/^Draft by 0tx · Local compatibility review/);
  assert.doesNotMatch(stdout,/release\.sh|SIMD-0685|If ExtendProgram is disabled/);
  assert.match(stdout,/No matching risk patterns.*Runtime compatibility remains untested/);
  assert.match(stdout,/solana --version.*release job/);
  assert.match(stdout,/recorded.*\n\s*npx @0tx\/cli preflight --demo/i);
});

test("a checkout without supported files distinguishes zero coverage from no matches",t=>{
  const {init,run}=fixture(t);
  init();
  const {stdout}=run();
  assert.match(stdout,/No supported files checked.*project root/);
  assert.doesNotMatch(stdout,/No matching risk patterns/);
  assert.match(stdout,/npx @0tx\/cli preflight --demo/);
});

test("recognize common CLI pin names and installer commands without extrapolating from tested versions",t=>{
  const {init,write,run}=fixture(t);
  init();
  write("job.yml","agave-version: v4.4.2\nsolana-cli-version: '4.4.2'\nversion: 4.3.2");
  write("release.sh","export SOLANA_CLI_VERSION=4.4.2\nagave-install init v4.3.2\nsolana-install init 4.4.1\n# agave-install init 4.4.2");
  const {stdout}=run();
  assert.match(stdout,/job\.yml:1.*CLI 4\.4\.2 pin · 3 locations\n  .*local test.*default deploy\s+left the original/);
  assert.match(stdout,/release\.sh:2.*CLI 4\.3\.2 pin\n  .*local test.*default deploy\s+left the original/);
  assert.match(stdout,/release\.sh:3.*CLI 4\.4\.1 pin\n  .*Untested/);
  assert.doesNotMatch(stdout,/job\.yml:3|release\.sh:4|If ExtendProgram is disabled/);
});

test("recognize pinned Agave CLI archives in CI without treating unrelated URLs as CLI versions",t=>{
  const {init,write,run}=fixture(t);
  init();
  const url = "https://github.com/anza-xyz/agave/releases/download/v4.3.2/solana-release-x86_64-unknown-linux-gnu.tar.bz2";
  write("build.yml",[
    "run: |",
    "  curl -sSfL -o /tmp/solana-release.tar.bz2 \\",
    "    " + url,
    "  curl " + url.replace("anza-xyz", "elsewhere"),
    "  curl " + url.replace("solana-release-", "sbf-sdk-"),
    "  curl " + url + ".sha256",
    "  curl https://example.invalid # " + url,
    "  echo " + url,
    '  curl -L "' + url.replace("4.3.2","4.5.2") + '"',
  ].join("\n"));
  const {stdout}=run();
  assert.match(stdout,/build\.yml:2 · CLI 4\.3\.2 pin\n/);
  assert.match(stdout,/build\.yml:9 · CLI 4\.5\.2 pin\n/);
  assert.doesNotMatch(stdout,/build\.yml:[4-8]|locations|tar\.bz2/);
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
  assert.match(stdout,/^Draft by 0tx · Recorded demo/);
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
  assert.match(run().stderr,/preflight --demo/);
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
  assert.match(stdout,/3\.1\.14 pin\n  .*untested/i);
  assert.doesNotMatch(stdout,/No matching risk|upgrade failed|confirmed regression/i);
});

test("preflight keeps known failure pins and their locations ahead of untested pins",t=>{
  const {init,write,run}=fixture(t);
  init();
  const pins=Array.from({length:8},(_,i)=>"SOLANA_VERSION=3.0."+i);
  write("versions.sh",[...pins,"SOLANA_VERSION=4.4.2","SOLANA_VERSION=4.4.2","SOLANA_VERSION=4.3.2"].join("\n"));
  const {stdout}=run();
  assert.match(stdout,/versions\.sh:9 · CLI 4\.4\.2 pin · 2 locations/);
  assert.match(stdout,/Also versions\.sh:10/);
  assert.match(stdout,/versions\.sh:11 · CLI 4\.3\.2 pin/);
  assert.ok(stdout.indexOf("4.3.2 pin")<stdout.indexOf("Untested version"));
  assert.match(stdout,/Additional matches omitted/);
  assert.equal(stdout.match(/ · CLI .* pin/g)?.length,8);
});

test("preflight keeps an unsupported sBPF build ahead of eight ordinary build headers",t=>{
  const {init,write,run,cwd}=fixture(t);
  init();
  mkdirSync(join(cwd,"target/deploy"),{recursive:true});
  const elf=Buffer.alloc(64);
  elf.set([127,69,76,70,2,1]);
  elf.writeUInt16LE(263,18);
  elf.writeUInt32LE(3,48);
  for(let i=0;i<8;i++) write("target/deploy/"+i+".so",elf);
  elf.writeUInt32LE(0,48);
  write("target/deploy/z.so",elf);
  const {stdout}=run();
  assert.match(stdout,/target\/deploy\/z\.so · sBPF v0 · Rebuild/);
  assert.match(stdout,/Additional matches omitted/);
});

test("preflight joins simple folded YAML runs at the first command line and hides arguments",t=>{
  const {init,write,run}=fixture(t);
  init();
  write("release.yml","- run: >-\n    solana --url mainnet\n    program extend $ID 100\n");
  write("deploy.yaml",[
    "steps:",
    "  - name: Ship",
    "    run: > # deploy",
    '      solana --url "https://private.invalid/?key=opaque"',
    "      -k private.json program",
    "      deploy hidden.so",
    "  - run: solana program extend $ID 200",
  ].join("\r\n"));
  const {stdout}=run();
  assert.match(stdout,/release\.yml:2 · solana program extend/);
  assert.match(stdout,/deploy\.yaml:4 · solana program deploy/);
  assert.match(stdout,/deploy\.yaml:7 · solana program extend/);
  assert.doesNotMatch(stdout,/mainnet|private|opaque|hidden|\$ID|No matching/);
});

test("preflight never folds across literal blocks, indentation changes, blank lines or comments",t=>{
  const {init,write,run}=fixture(t);
  init();
  write("release.yml",[
    "- run: |-", "    solana -um", "    program extend $ID 100",
    "- run: >-", "    solana -um", "", "    program extend $ID 100",
    "- run: >-", "    solana -um", "      program extend $ID 100",
    "- run: >-", "    solana -um", "    # comment", "    program extend $ID 100",
    "- run: >-", "    solana -um", "  program extend $ID 100",
    "- run: >-", "    echo", "    solana -um program extend $ID 100",
    "- run: >-", "    solana -um program extend", "    --help",
  ].join("\n"));
  write("release.sh","run: >-\n  solana -um\n  program extend $ID 100");
  const {stdout}=run();
  assert.doesNotMatch(stdout,/Program upgrades|solana program extend/);
  assert.match(stdout,/No matching risk patterns/);
});

test("the CLI reports the installed package version outside Git",t=>{
  const {cwd}=fixture(t);
  const pkg=JSON.parse(readFileSync(new URL("./package.json",import.meta.url),"utf8"));
  for(const flag of ["--version","-v"]){
    const r=spawnSync(process.execPath,[cli,flag],{cwd,encoding:"utf8"});
    assert.equal(r.status,0,r.stderr);
    assert.equal(r.stdout,pkg.version+"\n");
  }
});

test("npm ships the CLI and init workflow without Action-only modules, tests or examples",()=>{
  const cwd=fileURLToPath(new URL(".",import.meta.url));
  const [pack]=JSON.parse(execFileSync("npm",["pack","--dry-run","--ignore-scripts","--offline","--json"],{cwd,encoding:"utf8"}));
  // Include literal imports, dynamic imports and new URL() entry points.
  const modules=new Set(["cli.mjs"]);
  for (const file of modules) {
    const source=readFileSync(join(cwd,file),"utf8");
    for (const [,name] of source.matchAll(/["']\.\/([\w.-]+\.mjs)["']/g)) modules.add(name);
  }
  assert.deepEqual(pack.files.map(f=>f.path).sort(),
    [...modules,"draft-preview.yml","package.json","README.md","LICENSE"].sort());
});

test("Rust resolves scoped v0 builders through imports and type aliases at the call site", t=>{
  const {init,write,run}=fixture(t);
  init();
  write("send.rs",[
    "use solana_message::{v0::{Message as Wire}, v1::Message as New};",
    "type Old = Wire;",
    "fn send() {",
    "    Old :: try_compile(payer, ix, tables, hash);",
    "    { use unrelated::Wire; Wire::try_compile(args); }",
    "    Wire::try_compile(args);",
    "    New::try_compile(args);",
    "}",
    "use solana_sdk::message::v0 as legacy;",
    "fn other() { legacy::Message::try_compile(args); }",
    "mod second { use solana_message::v0::Message; fn f() { Message::try_compile(args); } }",
  ].join("\n"));
  const {stdout}=run();
  for (const ln of [4,6,10,11]) assert.ok(stdout.includes("send.rs:"+ln+" · "),stdout);
  assert.doesNotMatch(stdout,/send\.rs:[57] |Partial/);
});

test("Rust skips raw strings, nested comments, historical decoding and unrelated builders", t=>{
  const {init,write,run}=fixture(t);
  init();
  write("read.rs",[
    'const EXAMPLE: &str = r##"a "v0::Message::try_compile(x)" example"##;',
    '/* outer /* inner */ MessageV0::try_compile(args); */',
    'use local::{MessageV0, v0};',
    'fn read() { MessageV0::try_compile(x); v0::Message::try_compile(x);',
    '  match msg { VersionedMessage::V0(m) => inspect(m), _ => () } }',
    'mod other { struct MessageV0; fn f() { MessageV0::try_compile(x); } }',
    'fn old() { let _ = solana_message::v0::Message::deserialize(data); }',
  ].join("\n"));
  const {stdout}=run();
  assert.match(stdout,/1 file checked/);
  assert.doesNotMatch(stdout,/read\.rs:|Partial|SIMD-0741/);
});

test("Rust rent estimates resolve same-file constants across lines, retaining units", t=>{
  const {init,write,run}=fixture(t);
  init();
  write("rates.rs",[
    "const LAMPORTS_PER_BYTE_YEAR: u64 = 3_480;",
    "const SPACE: usize = 128;",
    "fn cost(size: usize) {",
    "  let min_rent =",
    "      ((size + SPACE) as u64)",
    "      * (LAMPORTS_PER_BYTE_YEAR * 2);",
    "  let quote = Rent::get()?.minimum_balance(128);",
    "  let rent_per_byte = quote;",
    "  let current = 3000 * (size + 128);",
    "  let rent = (size + 128) * live_rate();",
    "  { let LAMPORTS_PER_BYTE_YEAR = dynamic(); let rent = (size + 128) * LAMPORTS_PER_BYTE_YEAR; }",
    "}",
  ].join("\n"));
  const {stdout}=run();
  assert.match(stdout,/rates\.rs:1 · 3,480 lamports per byte per year/);
  assert.match(stdout,/rates\.rs:4 · 6,960 lamports per byte/);
  assert.equal((stdout.match(/rates\.rs:/g)||[]).length,2,stdout);
});

test("Rust separates an empty account deposit from per-byte rates and marks test sources", t=>{
  const {init,write,run,cwd}=fixture(t);
  init();
  mkdirSync(join(cwd,"tests"));
  write("tests/empty.rs","const RENT_MINIMUM_FOR_EMPTY_ACCOUNT: u64 = 890_880;");
  write("main.rs",[
    "#[cfg(test)] mod tests { fn build(){ v0::Message::try_compile(x); } }",
    "#[test] fn quote() { const RENT_PER_BYTE: u64 = 1234; }",
    "fn real() { let rent = Rent::get()?.minimum_balance(0); }",
  ].join("\n"));
  const {stdout}=run();
  assert.match(stdout,/tests\/empty\.rs:1 · 890,880 lamports for an empty account · test file/);
  assert.match(stdout,/main\.rs:1 · v0::Message::try_compile · test code/);
  assert.match(stdout,/main\.rs:2 · 1,234 lamports per byte · test code/);
  assert.doesNotMatch(stdout,/890,880 lamports per byte|main\.rs:3|Partial/);
});

test("Rust syntax errors mark partial coverage without hiding a valid sibling file", t=>{
  const {init,write,run}=fixture(t);
  init();
  write("broken.rs","fn broken( { v0::Message::try_compile(x);");
  write("valid.rs","fn good(){ v0::Message::try_compile(x); }");
  const {stdout}=run();
  assert.match(stdout,/1 file checked · Partial · 1 skipped/);
  assert.match(stdout,/valid\.rs:1/);
  assert.doesNotMatch(stdout,/broken\.rs:/);
});

test("Rust inline tests cannot crowd out a builder in application code", t=>{
  const {init,write,run}=fixture(t);
  init();
  write("a.rs","#[cfg(test)] mod tests { fn example() {\n"+"MessageV0::try_compile(opts);\n".repeat(10)+"} }");
  write("z.rs","fn send() { v0::Message::try_compile(p,ix,t,h); }");
  const {stdout}=run();
  assert.match(stdout,/z\.rs:1 .*try_compile/);
  assert.ok(stdout.indexOf("z.rs:1") < stdout.indexOf("a.rs:"));
  assert.match(stdout,/Additional matches omitted/);
});

test("Rust closures and loop bindings hide outer estimates, while chained integer factors stay visible", t=>{
  const {init,write,run}=fixture(t);
  init();
  write("estimates.rs",[
    "fn cost(size: usize) {",
    "  let rate = 3_480u64;",
    "  let min_rent = (size + 128) * rate * 2;",
    "  let quote = |rate| { let rent_per_byte = rate; };",
    "  for rate in rpc.quotes() { let rent_per_byte = rate; }",
    "  let rent = (size + 128) * rate * quote();",
    "  let rent_bytes = size + 128;",
    "}",
  ].join("\n"));
  const {stdout}=run();
  assert.match(stdout,/estimates\.rs:3 · 6,960 lamports per byte/);
  assert.equal((stdout.match(/estimates\.rs:/g)||[]).length,1,stdout);
});

test("Rust inner test attributes and nested imports classify real call sites only", t=>{
  const {init,write,run}=fixture(t);
  init();
  write("helpers.rs",[
    "#![cfg(test)]",
    "use solana_message::{v0::{self as legacy, Message as Old}, v1::Message};",
    "fn calls() {",
    "  legacy::Message::try_compile(args);",
    "  Old::try_compile(args);",
    "  Message::try_compile(args);",
    "}",
  ].join("\n"));
  const {stdout}=run();
  assert.match(stdout,/helpers\.rs:4 .*try_compile · test code/);
  assert.match(stdout,/helpers\.rs:5 .*try_compile · test code/);
  assert.doesNotMatch(stdout,/helpers\.rs:6|Partial/);
});

test("Rust distinguishes an integer suffix on the byte overhead from an unrelated u128 type",t=>{
  const {init,write,run}=fixture(t);
  init();
  write("wide.rs","fn cost(space: usize) { let min_rent = 6_960u64 * (128_usize + space) as u64; }");
  write("math.rs","fn rent(current: u128) -> u128 { current * 2 }");
  const {stdout}=run();
  assert.match(stdout,/wide\.rs:1 · 6,960 lamports per byte/);
  assert.doesNotMatch(stdout,/math\.rs:|Partial/);
});

test("release hints distinguish live, staged and proposed changes in one dated offline snapshot",t=>{
  const {init,write,run}=fixture(t);
  init();
  write("release.sh","solana program extend $PROGRAM 1024");
  write("client.ts",[
    "rpc.getBlock(slot, {maxSupportedTransactionVersion: 0});",
    "rpc.getBlock(slot, {maxSupportedTransactionVersion: 1});",
    "const rent = (accountSize + 128) * 6960;",
    "message.compileToV0Message();",
  ].join("\n"));
  const {stdout,status}=run();
  assert.equal(status,0);
  assert.match(stdout,/Mainnet \+ devnet snapshot · Dec 30, 2026 PT/);
  assert.equal(stdout.match(/snapshot/g)?.length,1);
  assert.deepEqual(stdout.split("\n").filter(s=>s.includes("SIMD-")),[
    "ExtendProgram removal · SIMD-0685 · ○ Not live",
    "v1 transactions · SIMD-0385 · ● Live",
    "Fixed rent estimates · SIMD-0437 · ◐ 3/5 steps live",
    "v0 transaction removal · SIMD-0741 · ○ Proposed",
    "v2 transactions · SIMD-0759 · ○ In development",
  ]);
  assert.match(stdout,/No live cluster check/);
  assert.doesNotMatch(run("--demo").stdout,/snapshot|[●◐○]/);
});

test("a clean checkout has no rollout indicators or network claims",t=>{
  const {init,write,run}=fixture(t);
  init();
  write("app.ts","const n=1;");
  const {stdout}=run();
  assert.match(stdout,/No matching risk patterns/);
  assert.doesNotMatch(stdout,/snapshot|SIMD-|[●◐○]/);
});
