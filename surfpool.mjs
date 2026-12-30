import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { once } from "node:events";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { MAX_OUTCOMES } from "./coverage.mjs";
import { messageKey, recordCompute } from "./compute.mjs";
import { MAX_TRANSACTIONS, lockMessage, recordLocks, uncheckedRequest } from "./contention.mjs";

// Only borrow the project's local RPC port. Never execute its Runbooks or load its signers.
export function localPort(workDir) {
  const file = join(workDir, "txtx.yml");
  if (!existsSync(file)) return 8899;
  const stat = lstatSync(file);
  assert(stat.isFile() && stat.size <= 256 * 1024, "Expected a regular txtx.yml up to 256 KiB.");
  const parsed = spawnSync("ruby", ["--disable-gems", "-ryaml", "-e", `
    local = YAML.safe_load(STDIN.read).dig("environments", "localnet") || {}
    puts [local["rpc_api_url"], local["svm_api_url"]].compact.uniq
  `], { input: readFileSync(file), encoding: "utf8", env: { PATH: "/usr/bin:/bin" }, timeout: 5000 });
  assert(parsed.status === 0, "Could not read localnet settings from txtx.yml with Ruby YAML.");
  const url = parsed.stdout.trim();
  if (!url) return 8899;
  const match = /^http:\/\/(?:localhost|127\.0\.0\.1):(\d{1,5})\/?$/.exec(url);
  const port = Number(match?.[1]);
  assert(port >= 1024 && port < 65535, "Set one loopback localnet URL in txtx.yml (http://127.0.0.1:8899).");
  return port;
}

// Match runtime frames for this program, including CPI. Program log text and transaction totals are not per-call CU.
export function observeLogs(trace, programId, logs, message, locks, number) {
  if (!Array.isArray(logs)) { trace.partial = true; return; }
  const stack = [];
  let succeeded = false, rejected = false;
  for (const line of logs) {
    if (typeof line !== "string") continue;
    const invoked = /^Program (\w+) invoke \[(\d+)\]$/.exec(line);
    if (invoked) {
      if (+invoked[2] !== stack.length + 1) trace.partial = true;
      stack.push({id:invoked[1], cpis:0, cpi_cu:0, logs:0, estimated_log_cu:0});
      continue;
    }
    const frame = stack.at(-1);
    if (!frame) continue;
    // Surfpool 1.12.0 uses Agave 4.3.2. Program log syscalls cost 100 CU or the UTF-8 length if larger.
    if (line.startsWith("Program log: ")) {
      frame.logs++;
      frame.estimated_log_cu += Math.max(100, Buffer.byteLength(line.slice("Program log: ".length)));
    }
    // Anchor labels belong to the current frame, never a caller up the CPI stack.
    const label = /^Program log: Instruction: ([A-Za-z_]\w{0,63})$/.exec(line);
    if (label) frame.name ??= label[1];
    const consumed = /^Program (\w+) consumed (\d+) of \d+ compute units$/.exec(line);
    if (consumed?.[1] === frame.id && Number.isSafeInteger(+consumed[2])) frame.cu = +consumed[2];
    const end = /^Program (\w+) (success$|failed:)/.exec(line);
    if (!end) continue;
    if (frame.id !== end[1]) { trace.partial = true; return; }
    stack.pop();
    const parent = stack.at(-1);
    if (!parent && end[2] === "failed:") rejected = true;
    if (parent) {
      // The child's inclusive CU already contains all its descendants.
      parent.cpis++;
      parent.cpi_cu = parent.cpi_cu == null || frame.cu == null ? null : parent.cpi_cu + frame.cu;
    }
    if (frame.id !== programId) continue;
    const {cu, name} = frame;
    const failed = end[2] === "failed:";
    recordCompute(trace, failed ? null : frame, parent ? undefined : message);
    const outcome = failed ? ":err" : ":ok";
    trace.paths.add("*" + outcome);
    if (!name) {
      (trace.unlabeled ??= new Set()).add(outcome.slice(1));
    } else if (!trace.overflow && !trace.paths.has(name + outcome)) {
      const totals = Number(trace.paths.has("*:ok")) + Number(trace.paths.has("*:err"));
      if (trace.paths.size - totals >= MAX_OUTCOMES) trace.overflow = true;
      else trace.paths.add(name + outcome);
    }
    trace.calls++;
    if (failed) trace.failed++;
    else succeeded = true;
    const key = failed ? "failedCu" : "successCu";
    if (cu != null) {
      trace[key] = Math.max(trace[key] ?? 0, cu);
      trace.maxCu = Math.max(trace.maxCu ?? 0, cu);
    }
  }
  if (stack.length) trace.partial = true;
  // A successful frame can precede a failed instruction. Count only whole successful transactions, once.
  if (succeeded && !rejected && locks !== undefined) recordLocks(trace, locks, number);
}

function unconfirmed(trace, number, reason) {
  trace.partial = true;
  uncheckedRequest(trace, number, reason);
}

function observeResult(trace, programId, result, logs, {key, locks, number}) {
  if (result?.err === undefined || !Array.isArray(logs)) {
    unconfirmed(trace, number, result?.err === undefined ? "status unavailable" : "logs unavailable");
  }
  observeLogs(trace, programId, logs, key, result?.err === null ? locks ?? null : undefined, number);
}

// Observe bounded copies while streaming the full RPC exchange unchanged.
function readJson(stream, limit, trace, accept) {
  const parts = [];
  stream.on("data", chunk => {
    limit -= chunk.length;
    if (limit >= 0) parts.push(chunk);
  });
  stream.on("end", () => {
    if (limit < 0) { trace.partial = true; return; }
    let data;
    try { data = JSON.parse(Buffer.concat(parts)); } catch { trace.partial = true; return; }
    accept(Array.isArray(data) ? data : [data]);
  });
}

// Simulations never enter transaction history. Inspect the local RPC response, never test stdout.
function observeRpc(port, programId, trace, sent) {
  let number = 0;
  return createServer((req, res) => {
    if (!trace.running) return res.writeHead(503).end();
    const methods = new Map();
    if (req.method === "POST") readJson(req, 256 * 1024, trace, calls => {
      for (const call of calls) {
        if (call?.method === "simulateTransaction" || call?.method === "sendTransaction") {
          // Confirmations can arrive out of order. Assign positions before forwarding.
          if (methods.has(call.id)) {
            const prior = methods.get(call.id);
            if (prior) unconfirmed(trace, prior.number, "duplicate RPC id");
            unconfirmed(trace, ++number, "duplicate RPC id");
            methods.set(call.id, null);
          } else {
            methods.set(call.id, {method:call.method, number:++number, key:messageKey(call), locks:lockMessage(call)});
          }
        }
      }
    });
    const upstream = request({ host: "127.0.0.1", port, method: req.method,
      headers: { "content-type": "application/json" } }, reply => {
      if (methods.size) readJson(reply, 2 * 1024 * 1024, trace, responses => {
        for (const r of responses) {
          const entry = methods.get(r?.id);
          if (!entry) continue;
          methods.delete(r.id);
          if (entry.method === "simulateTransaction") {
            const value = r?.result?.value;
            observeResult(trace, programId, value, value?.logs, entry);
          } else if (r?.error?.code === -32002) {
            observeResult(trace, programId, {err:r.error}, r.error.data?.logs, entry);
          } else if (typeof r?.result !== "string") unconfirmed(trace, entry.number, "send unavailable");
          else if (sent.has(r.result)) unconfirmed(trace, entry.number, "duplicate submission");
          else if (sent.size >= MAX_TRANSACTIONS) unconfirmed(trace, entry.number, "history limit");
          else sent.set(r.result, entry);
        }
        for (const entry of methods.values()) if (entry) unconfirmed(trace, entry.number, "response unavailable");
      });
      reply.on("error", () => res.destroy());
      res.writeHead(reply.statusCode, reply.headers);
      reply.pipe(res);
    });
    upstream.on("error", () => res.destroy());
    res.on("close", () => upstream.destroy());
    req.pipe(upstream);
  });
}

export async function withSurfpool({ bin, workDir, programId, binary }, run) {
  const port = localPort(workDir);
  assert(bin && existsSync(bin), "Surfpool executable missing. Check the Surfpool install step.");
  assert(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(programId), "Invalid DRAFT_PROGRAM_ID for Surfpool.");
  const trace = { calls: 0, failed: 0, paths: new Set() };
  const sent = new Map();
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const backend = probe.address().port;
  const url = "http://127.0.0.1:" + backend;
  const server = observeRpc(backend, programId, trace, sent);
  try {
    server.listen(port, "127.0.0.1");
    await once(server, "listening");
    server.unref();
  } catch {
    throw new Error("Surfpool local RPC port unavailable. Stop the existing validator or change txtx.yml.");
  } finally {
    probe.close();
  }
  const home = mkdtempSync(join(tmpdir(), "draft-surfpool-"));
  const child = spawn(bin, ["start", "--offline", "--no-deploy", "--ci", "--host", "127.0.0.1",
    "--port", String(backend), "--ws-port", String(port + 1), "--studio-port", "0"], {
    cwd: home, env: { HOME: home, PATH: "/usr/bin:/bin" }, stdio: "ignore",
  });
  let stopped = false;
  const done = new Promise(resolve => {
    child.on("error", () => { stopped = true; });
    child.once("close", () => { stopped = true; resolve(); });
  });
  async function rpc(method, params) {
    assert(!stopped, "Surfpool exited early.");
    const res = await fetch(url, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(5000), headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    const data = await res.json();
    assert(res.ok && !data.error && data.id === 1 && !stopped, "Surfpool RPC failed during " + method + ".");
    return data.result;
  }
  async function checkBytes() {
    const program = (await rpc("getAccountInfo", [programId, { encoding: "jsonParsed" }]))?.value;
    const address = program?.data?.parsed?.info?.programData;
    assert(program?.executable && address, "Surfpool did not load the program.");
    const account = (await rpc("getAccountInfo", [address, { encoding: "base64" }]))?.value;
    const bytes = Buffer.from(account?.data?.[0] ?? "", "base64");
    // Loader-v3 ProgramData includes a 45-byte header before the executable.
    assert(bytes.length === 45 + binary.length && bytes.readUInt32LE(0) === 3 && bytes.subarray(45).equals(binary),
      "Surfpool program bytes differ from the Draft build.");
  }
  try {
    const until = Date.now() + 15000;
    while (await rpc("getHealth", []).catch(() => null) !== "ok") {
      assert(!stopped && Date.now() < until, "Offline Surfpool did not start. Check the binary and local ports.");
      await sleep(100);
    }
    await rpc("surfnet_writeProgram", [programId, binary.toString("hex"), 0]);
    await checkBytes();
    trace.running = true;
    const exit = await run("http://127.0.0.1:" + port, trace);
    trace.running = false;
    await Promise.all([...sent].map(async ([signature, entry]) => {
      const tx = await rpc("getTransaction", [signature, {commitment: "confirmed", maxSupportedTransactionVersion: 1}]).catch(() => null);
      observeResult(trace, programId, tx?.meta, tx?.meta?.logMessages, entry);
    }));
    if (exit === 0) {
      await checkBytes();
      trace.rechecked = true;
    }
    return exit;
  } finally {
    server.close();
    server.closeAllConnections();
    if (!stopped) {
      child.kill("SIGTERM");
      const timer = setTimeout(() => child.kill("SIGKILL"), 2000);
      await done;
      clearTimeout(timer);
    }
    rmSync(home, { recursive: true, force: true });
  }
}
