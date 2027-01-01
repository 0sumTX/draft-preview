// Run locked Rust tests with a temporary, observation-only LiteSVM Cargo override
// and emit a machine-readable execution + binary receipt (0tx.litesvm.receipt.v1).
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";

// Observation-only helper appended to the temporary LiteSVM copy.
// Never logs transaction payloads, account contents or secrets.
const OBSERVE_MOD = String.raw`
mod __draft_observe {
    use std::fmt::Write as _;
    use std::io::Write as _;
    use std::sync::{Mutex, Once};

    static START: Once = Once::new();
    static LOCK: Mutex<()> = Mutex::new(());

    pub(crate) fn write(line: &str) {
        if let Some(path) = std::env::var_os("DRAFT_LITESVM_EVENTS") {
            let _guard = LOCK.lock().unwrap_or_else(|e| e.into_inner());
            if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(path) {
                let _ = f.write_all(line.as_bytes());
            }
        }
    }

    pub(crate) fn clean(s: &str) -> String {
        s.chars()
            .map(|c| if c == '\t' || c == '\n' || c == '\r' { ' ' } else { c })
            .take(240)
            .collect()
    }

    pub(crate) fn thread_name() -> String {
        clean(std::thread::current().name().unwrap_or("unnamed"))
    }

    pub(crate) fn program(id: &impl std::fmt::Display, bytes: &[u8]) {
        let digest = solana_sha256_hasher::hash(bytes);
        let mut hex = String::with_capacity(64);
        for b in digest.to_bytes() {
            let _ = write!(&mut hex, "{b:02x}");
        }
        write(&format!("program\t{}\t{}\t{}\t{}\n", thread_name(), id, hex, bytes.len()));
    }

    pub(crate) fn tx(
        caller: &'static std::panic::Location<'static>,
        err: Option<String>,
        logs: &[String],
    ) {
        START.call_once(|| write("observed\n"));
        let mut invoked: Vec<&str> = Vec::new();
        let mut failed_prog = "";
        for line in logs {
            if let Some(rest) = line.strip_prefix("Program ") {
                if let Some((prog, tail)) = rest.split_once(' ') {
                    if tail.starts_with("invoke [") {
                        if !invoked.contains(&prog) {
                            invoked.push(prog);
                        }
                    } else if tail.starts_with("failed:") {
                        failed_prog = prog;
                    }
                }
            }
        }
        let invoked_list = invoked.join(",");
        let (status, err_text) = match err {
            None => ("ok", String::new()),
            Some(e) => ("err", clean(&e)),
        };
        write(&format!(
            "tx\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\n",
            thread_name(),
            status,
            if invoked.is_empty() { 0 } else { 1 },
            err_text,
            clean(failed_prog),
            clean(&invoked_list),
            clean(caller.file()),
            caller.line(),
            caller.column()
        ));
    }
}
`;

const PROGRAM_HOOK = `        if !PREVERIFIED && program_bytes.starts_with(b"\\x7fELF") {
            crate::__draft_observe::program(&program_id, program_bytes);
        }\n`;

const CPI_HOOK_WITH_CALLER = `        {
            let __t = crate::__draft_observe::thread_name();
            for __i in 0..ctx.get_instruction_trace_length() {
                if let Ok(__ic) = ctx.get_instruction_context_at_index_in_trace(__i) {
                    let __h = __ic.get_stack_height();
                    if __h > 1 {
                        let __caller = ctx
                            .get_instruction_context_at_index_in_trace(__ic.get_index_of_caller())
                            .ok()
                            .and_then(|__c| __c.get_index_of_program_account_in_transaction().ok())
                            .and_then(|__p| ctx.get_key_of_account_at_index(__p).ok())
                            .map(|__k| __k.to_string())
                            .unwrap_or_default();
                        if let Ok(__pidx) = __ic.get_index_of_program_account_in_transaction() {
                            if let Ok(__callee) = ctx.get_key_of_account_at_index(__pidx) {
                                let mut __sig = 0u32;
                                let mut __wr = 0u32;
                                for __j in 0..__ic.get_number_of_instruction_accounts() {
                                    if __ic.is_instruction_account_signer(__j).unwrap_or(false) {
                                        __sig += 1;
                                    }
                                    if __ic.is_instruction_account_writable(__j).unwrap_or(false) {
                                        __wr += 1;
                                    }
                                }
                                crate::__draft_observe::write(&format!(
                                    "cpi\\t{}\\t{}\\t{}\\t{}\\t{}\\t{}\\n",
                                    __t, __caller, __callee, __h, __sig, __wr
                                ));
                            }
                        }
                    }
                }
            }
        }\n`;

const CPI_HOOK_DFS = `        {
            let __t = crate::__draft_observe::thread_name();
            let mut __stack: Vec<String> = Vec::new();
            for __i in 0..ctx.get_instruction_trace_length() {
                if let Ok(__ic) = ctx.get_instruction_context_at_index_in_trace(__i) {
                    let __h = __ic.get_stack_height();
                    let __prog = __ic
                        .get_index_of_program_account_in_transaction()
                        .ok()
                        .and_then(|__p| ctx.get_key_of_account_at_index(__p).ok())
                        .map(|__k| __k.to_string())
                        .unwrap_or_default();
                    if __h >= 1 {
                        if __stack.len() >= __h {
                            __stack.truncate(__h - 1);
                        }
                        let __caller = if __h > 1 {
                            __stack.get(__h - 2).cloned().unwrap_or_default()
                        } else {
                            String::new()
                        };
                        __stack.push(__prog.clone());
                        if __h > 1 && !__prog.is_empty() {
                            let mut __sig = 0u32;
                            let mut __wr = 0u32;
                            for __j in 0..__ic.get_number_of_instruction_accounts() {
                                if __ic.is_instruction_account_signer(__j).unwrap_or(false) {
                                    __sig += 1;
                                }
                                if __ic.is_instruction_account_writable(__j).unwrap_or(false) {
                                    __wr += 1;
                                }
                            }
                            crate::__draft_observe::write(&format!(
                                "cpi\\t{}\\t{}\\t{}\\t{}\\t{}\\t{}\\n",
                                __t, __caller, __prog, __h, __sig, __wr
                            ));
                        }
                    }
                }
            }
        }\n`;

const TX_HOOK = `        {
            let __caller = std::panic::Location::caller();
            if __caller.file() != file!() {
                let __err = tx_result.as_ref().err().map(|e| format!("{e:?}"));
                crate::__draft_observe::tx(__caller, __err, &meta.logs);
            }
        }\n`;

function insertUnique(source, anchor, snippet, position, label) {
  const first = source.indexOf(anchor);
  if (first < 0 || source.indexOf(anchor, first + 1) >= 0) {
    throw Error(`Unsupported LiteSVM source: missing unique ${label} anchor.`);
  }
  const at = position === "after" ? first + anchor.length : first;
  return source.slice(0, at) + snippet + source.slice(at);
}

/** Patch a temporary copy of LiteSVM src/lib.rs across supported 0.11–0.18+ releases. */
export function instrumentLiteSvmSource(source, { hasCallerIndex = true } = {}) {
  const sendAnchor = "    pub fn send_transaction(&mut self,";
  const sendIdx = source.indexOf(sendAnchor);
  if (sendIdx < 0 || source.indexOf(sendAnchor, sendIdx + 1) >= 0) {
    throw Error("Unsupported LiteSVM source: missing unique send_transaction anchor.");
  }
  const errAnchor = "        if let Err(tx_err) = tx_result {";
  const errIdx = source.indexOf(errAnchor, sendIdx);
  if (errIdx < 0) throw Error("Unsupported LiteSVM source: missing send_transaction result anchor.");

  let patched =
    source.slice(0, sendIdx) +
    "    #[track_caller]\n" +
    source.slice(sendIdx, errIdx) +
    TX_HOOK +
    source.slice(errIdx);

  const addFn = patched.indexOf("    fn add_program_internal<const PREVERIFIED: bool>(");
  if (addFn < 0) throw Error("Unsupported LiteSVM source: missing add_program_internal anchor.");
  const idLine = "        let program_id = program_id.into();\n";
  const idIdx = patched.indexOf(idLine, addFn);
  if (idIdx < 0 || idIdx - addFn > 400) {
    throw Error("Unsupported LiteSVM source: missing program_id binding in add_program_internal.");
  }
  patched = patched.slice(0, idIdx + idLine.length) + PROGRAM_HOOK + patched.slice(idIdx + idLine.length);

  patched = insertUnique(
    patched,
    "let inner_instructions = inner_instructions_list_from_instruction_trace(&ctx);",
    hasCallerIndex ? CPI_HOOK_WITH_CALLER : CPI_HOOK_DFS,
    "before",
    "inner_instructions",
  );

  return patched + "\n" + OBSERVE_MOD;
}

// Deliberately narrow. A typed runtime event supplies the fact; this ranks direct assertions.
export function acceptsAnyError(source, line, column) {
  const lines = source.split(/\r?\n/);
  const text = lines[line - 1];
  if (!text || !Number.isSafeInteger(column) || column < 1) return false;
  const offset = [...text].slice(0, column - 1).join("").length;
  const before = text.slice(0, offset);
  const after = [text.slice(offset), ...lines.slice(line, line + 4)].join("\n");
  const call = after.match(/^send_transaction\s*\(\s*\w+\s*\)/);
  if (!call) return false;
  const tail = after.slice(call[0].length);
  if (/^\s*assert!\s*\(\s*\w+\s*\.\s*$/.test(before)) {
    return /^\s*\.\s*is_err\s*\(\s*\)\s*[,)]/.test(tail);
  }
  const bind = before.match(/^\s*let\s+(\w+)\s*=\s*\w+\s*\.\s*$/);
  const check = tail.match(/^\s*;\s*assert!\s*\(\s*(\w+)\s*\.\s*is_err\s*\(\s*\)\s*[,)]/);
  return Boolean(bind && check && bind[1] === check[1]);
}

// Recognize only an immediate, direct assertion on this send. Helpers and
// unmatched Rust syntax keep the refusal change visible for review.
function checksProgramError(source, line, column, error, name) {
  const match = /^InstructionError\((\d+), Custom\((\d+)\)\)$/.exec(error);
  if (!match || line < 1 || column < 1) return false;
  const [, index, code] = match;
  const lines = source.split(/\r?\n/);
  const call = [...(lines[line - 1] ?? "")];
  const before = call.slice(0, column - 1).join("");
  const binding = (before.trim() === "." ? lines[line - 2] + before : before)
    .match(/^\s*let\s+(\w+)\s*=\s*\w+\s*\.\s*$/);
  if (!binding) return false;
  const tail = [call.slice(column - 1).join(""), ...lines.slice(line, line + 10)]
    .join("\n").replace(/\s+/g, "").replace(/,\)/g, ")");
  const send = tail.match(/^send_transaction\(\w+\)\.(?:expect_err\("[^"]*"\)|unwrap_err\(\));/);
  if (!send) return false;
  const assertion = tail.slice(send[0].length);
  const checks = value => assertion.startsWith(
    `assert_eq!(${binding[1]}.err,TransactionError::InstructionError(${index},InstructionError::Custom(${value})));`,
  );
  return checks(code) || Boolean(name && checks(name + ".into()"));
}

const SKIP_DIRS = new Set(["target", ".git", "node_modules", ".anchor", "dist", "build"]);

function walkRustFiles(root) {
  const files = [];
  const visit = (dir) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) visit(join(dir, entry.name));
      } else if (entry.isFile() && entry.name.endsWith(".rs")) {
        const full = join(dir, entry.name);
        try {
          if (statSync(full).size <= 512 * 1024) files.push(full);
        } catch {
          // ignore transient files
        }
      }
    }
  };
  visit(root);
  return files;
}

/**
 * Best-effort workspace decoder for Solana custom program error codes.
 * ponytail: regex scan over Rust enums + optional IDL JSON; upgrade to syn/IDL-first if macro-generated enums appear.
 */
export function loadErrorCodes(root, idlPath) {
  const codes = new Map();
  const add = (code, label) => {
    if (!Number.isInteger(code) || code < 0) return;
    const prev = codes.get(code);
    if (!prev) {
      codes.set(code, label);
      return;
    }
    const existing = prev.split(" | ");
    const leaf = label.split("::").pop();
    // Avoid repeating the same variant name from both program source and generated client bindings.
    const sameLeafIdx = existing.findIndex((item) => item.split("::").pop() === leaf);
    if (sameLeafIdx >= 0) {
      if (label.length < existing[sameLeafIdx].length) {
        existing[sameLeafIdx] = label;
        codes.set(code, existing.join(" | "));
      }
      return;
    }
    codes.set(code, `${prev} | ${label}`);
  };

  if (idlPath && existsSync(idlPath)) {
    try {
      const idl = JSON.parse(readFileSync(idlPath, "utf8"));
      const errs = idl?.errors ?? idl?.program?.errors ?? [];
      if (Array.isArray(errs)) {
        for (const e of errs) {
          if (Number.isInteger(e?.code) && typeof e?.name === "string") add(e.code, e.name);
        }
      }
    } catch {
      // ignore unreadable optional IDL
    }
  }

  for (const file of walkRustFiles(root)) {
    let src;
    try {
      src = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    if (!src.includes("enum ")) continue;
    const enumRe = /((?:#\[[^\]]*\]\s*)*)(?:pub(?:\([^)]*\))?\s+)?enum\s+([A-Z]\w*)\s*\{([^}]*)\}/g;
    for (const match of src.matchAll(enumRe)) {
      const attrs = match[1] ?? "";
      const enumName = match[2];
      const body = match[3];
      const isAnchorError = attrs.includes("error_code");
      const isErrorEnum = isAnchorError || /Error|Err$/i.test(enumName) || attrs.includes("CodamaErrors");
      if (!isErrorEnum) continue;
      let nextAnchorCode = 6000;
      let nextExplicitCode = null;
      for (const rawLine of body.split(/\r?\n/)) {
        const line = rawLine.replace(/\/\/.*$/, "").trim();
        if (!line || line.startsWith("#") || line.startsWith("/*") || line.startsWith("*")) continue;
        const variant = line.match(/^([A-Z]\w*)(?:\s*=\s*(0x[0-9a-fA-F_]+|\d[\d_]*))?\s*,?$/);
        if (!variant) continue;
        const name = variant[1];
        if (variant[2]) {
          const val = Number.parseInt(variant[2].replaceAll("_", ""), variant[2].startsWith("0x") ? 16 : 10);
          add(val, `${enumName}::${name}`);
          nextExplicitCode = val + 1;
          nextAnchorCode = val + 1;
        } else if (isAnchorError) {
          add(nextAnchorCode++, `${enumName}::${name}`);
        } else if (nextExplicitCode !== null) {
          add(nextExplicitCode++, `${enumName}::${name}`);
        }
      }
    }
  }
  return codes;
}

export function decodeErrorCode(errorText, errorCodes) {
  const m = errorText.match(/Custom\((\d+)\)/);
  if (!m) return null;
  return errorCodes.get(Number(m[1])) ?? null;
}

function extractBraceBlock(src, openIdx) {
  let depth = 0;
  let inStr = false;
  let inLineComment = false;
  let inBlockComment = false;
  for (let i = openIdx; i < src.length; i++) {
    const c = src[i];
    const next = src[i + 1];
    if (inLineComment) {
      if (c === "\n") inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (c === "*" && next === "/") {
        inBlockComment = false;
        i++;
      }
      continue;
    }
    if (inStr) {
      if (c === "\\") i++;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === "/" && next === "/") {
      inLineComment = true;
      i++;
    } else if (c === "/" && next === "*") {
      inBlockComment = true;
      i++;
    } else if (c === '"') {
      inStr = true;
    } else if (c === "{") {
      depth++;
    } else if (c === "}") {
      depth--;
      if (depth === 0) return src.slice(openIdx, i + 1);
    }
  }
  return null;
}

const SPECIFIC_ERROR_CHECK_RE =
  /\b(?:Custom\s*\(|InstructionError|TransactionError|ProgramError|assert_custom_error|assert_instruction_error|assert_anchor_error|assert_error_code|assert_error\s*\(|unwrap_err\s*\(\s*\)\s*\.err|matches!\s*\([^;]*(?:Err|Error|Custom))/;
const BROAD_ASSERT_LINE_RE = /assert!\s*\([^;]*\.is_err\s*\(\s*\)|\.assert_failure\s*\(\s*\)/;

/**
 * Inspect a Rust test function by thread name (e.g. `freeze::wallet_entry_with_different_address_fails`)
 * to see whether it accepts any error via bare `.is_err()` / `.assert_failure()`.
 * ponytail: scans workspace .rs files by function name; skips ambiguous multi-file matches rather than guessing.
 */
export function findTestBroadAssertion(testName, root, rustCache) {
  if (!testName || testName === "unnamed") return null;
  const parts = testName.split("::");
  const leaf = parts[parts.length - 1];
  const modHint = parts.length > 1 ? parts[parts.length - 2] : null;
  if (!/^[a-zA-Z_]\w*$/.test(leaf)) return null;

  const fnRe = new RegExp(`(?:async\\s+)?fn\\s+${leaf}\\s*\\([^)]*\\)\\s*(?:->[^{]+)?\\{`, "g");
  const matches = [];
  for (const [file, src] of rustCache) {
    if (!src.includes(`fn ${leaf}`)) continue;
    for (const m of src.matchAll(fnRe)) {
      const openIdx = m.index + m[0].length - 1;
      const body = extractBraceBlock(src, openIdx);
      if (!body) continue;
      const prefix = src.slice(0, m.index);
      const startLine = prefix.split("\n").length;
      const hasModHint = modHint ? new RegExp(`\\bmod\\s+${modHint}\\b`).test(prefix) : false;
      matches.push({ file, startLine, body, hasModHint });
    }
  }
  if (!matches.length) return null;
  const preferred = modHint ? matches.filter((m) => m.hasModHint) : matches;
  const chosen = preferred.length === 1 ? preferred[0] : matches.length === 1 ? matches[0] : null;
  if (!chosen) return null;

  if (SPECIFIC_ERROR_CHECK_RE.test(chosen.body)) return null;
  const bodyLines = chosen.body.split(/\r?\n/);
  for (let i = 0; i < bodyLines.length; i++) {
    const cleanLine = bodyLines[i].replace(/\/\/.*$/, "");
    if (BROAD_ASSERT_LINE_RE.test(cleanLine)) {
      return {
        file: relative(root, chosen.file),
        line: chosen.startLine + i,
      };
    }
  }
  return null;
}

/** Compare declared Cargo workspace [[test]] targets against executed cargo test output. */
export function auditCargoManifest(metadata, cargoOutput, cargoArgs = []) {
  const wsIds = new Set(metadata.workspace_members ?? metadata.packages.map((p) => p.id));
  const selectedPkgs = new Set();
  const explicitTests = new Set();
  let scopedKinds = false;
  for (let i = 0; i < cargoArgs.length; i++) {
    const a = cargoArgs[i];
    if ((a === "-p" || a === "--package") && cargoArgs[i + 1]) selectedPkgs.add(cargoArgs[++i]);
    else if (a.startsWith("--package=")) selectedPkgs.add(a.slice("--package=".length));
    else if (a === "--test" && cargoArgs[i + 1]) {
      explicitTests.add(cargoArgs[++i]);
      scopedKinds = true;
    } else if (a.startsWith("--test=")) {
      explicitTests.add(a.slice("--test=".length));
      scopedKinds = true;
    } else if (["--lib", "--bins", "--bin", "--doc", "--examples", "--example"].includes(a)) {
      scopedKinds = true;
    }
  }

  const declared = [];
  for (const pkg of metadata.packages ?? []) {
    if (!wsIds.has(pkg.id)) continue;
    if (selectedPkgs.size && !selectedPkgs.has(pkg.name)) continue;
    for (const t of pkg.targets ?? []) {
      if (!Array.isArray(t.kind) || !t.kind.includes("test")) continue;
      if (scopedKinds && !explicitTests.has(t.name)) continue;
      declared.push({
        package: pkg.name,
        name: t.name,
        required_features: Array.isArray(t["required-features"]) ? [...t["required-features"]] : [],
      });
    }
  }

  // Strip ANSI color escapes (e.g. CARGO_TERM_COLOR=always set by rust-cache in CI).
  const plainOutput = cargoOutput.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "");
  const executedBins = new Set();
  const runningRe = /Running\s+(.+?)\s+\([^)]*[/\\]deps[/\\]([A-Za-z0-9_]+)-[0-9a-f]+(?:\.exe)?\)/g;
  for (const m of plainOutput.matchAll(runningRe)) executedBins.add(m[2]);
  for (const m of plainOutput.matchAll(/Running\s+tests\/([A-Za-z0-9_-]+)\.rs\b/g)) {
    executedBins.add(m[1].replaceAll("-", "_"));
  }

  let passed = 0;
  let failed = 0;
  let ignored = 0;
  let filteredOut = 0;
  const summaryRe = /test result: \w+\.\s+(\d+) passed;\s+(\d+) failed;\s+(\d+) ignored;\s+\d+ measured;\s+(\d+) filtered out/g;
  for (const m of plainOutput.matchAll(summaryRe)) {
    passed += Number(m[1]);
    failed += Number(m[2]);
    ignored += Number(m[3]);
    filteredOut += Number(m[4]);
  }

  const skippedTargets = declared.filter((t) => !executedBins.has(t.name.replaceAll("-", "_")));
  return {
    declared_test_targets: declared.length,
    executed_test_targets: declared.length - skippedTargets.length,
    passed,
    failed,
    ignored,
    filtered_out: filteredOut,
    skipped_targets: skippedTargets,
  };
}

const DOWNGRADE_TEST_RE = /downgrad|strip|no_signer|non_signer|least_privilege/i;

function makeFinding({
  id,
  kind,
  confidence,
  regression = "baseline",
  test = null,
  file = null,
  line = null,
  observed,
  expected_hint = null,
  suggested_fix,
  message,
}) {
  return { id, kind, confidence, regression, test, file, line, observed, expected_hint, suggested_fix, message };
}

/**
 * Parse raw LiteSVM events (supports both legacy `duplicate` lines and v1 `program`/`tx`/`cpi` lines).
 * Distinguishes loaded vs invoked vs exercised programs, and confirmed issues vs observations.
 */
export function readObservations(events, root, options = {}) {
  root = realpathSync(root);
  const rows = events.trimEnd() ? events.trimEnd().split("\n") : [];
  if (!rows.includes("observed")) {
    throw Error("No LiteSVM send_transaction calls observed. Check the test selection and runtime.");
  }

  const rustCache = new Map();
  for (const file of walkRustFiles(root)) {
    try {
      rustCache.set(file, readFileSync(file, "utf8"));
    } catch {
      // skip unreadable files
    }
  }
  const errorCodes = options.errorCodes ?? loadErrorCodes(root, options.idlPath);

  const duplicateFix = "Call svm.expire_blockhash() before getting the next blockhash, sign again and assert the intended program error. For a deliberate duplicate, assert TransactionError::AlreadyProcessed.";
  const programsByKey = new Map();
  const userProgramIds = new Set();
  const programStats = new Map(); // program_id -> { invoked_tx_count, succeeded_tx_count, failed_tx_count }
  const cpiByKey = new Map();
  const failuresByKey = new Map();
  const assertedFailures = new Set();
  const findingsById = new Map();
  const legacyFindings = new Map();
  let duplicates = 0;
  let totalTx = 0;
  let failedTx = 0;
  let preProgramRejections = 0;

  const bumpProgramStat = (progId, ok) => {
    if (!progId) return;
    const s = programStats.get(progId) ?? { invoked_tx_count: 0, succeeded_tx_count: 0, failed_tx_count: 0 };
    s.invoked_tx_count += 1;
    if (ok) s.succeeded_tx_count += 1;
    else s.failed_tx_count += 1;
    programStats.set(progId, s);
  };

  const addFinding = (f) => {
    if (!findingsById.has(f.id)) findingsById.set(f.id, f);
  };

  for (const row of rows) {
    if (row === "observed" || !row) continue;

    // Backwards-compatible legacy format: duplicate\t<name>\t<file>\t<line>\t<col>
    if (row.startsWith("duplicate\t")) {
      const match = row.match(/^duplicate\t([^\t]+)\t([^\t]+)\t([1-9]\d*)\t([1-9]\d*)$/);
      if (!match) throw Error("Invalid LiteSVM event.");
      duplicates++;
      failedTx++;
      totalTx++;
      preProgramRejections++;
      const [, name, file, line, column] = match;
      let path;
      try {
        path = realpathSync(resolve(root, file));
      } catch {
        continue;
      }
      if (!path.startsWith(root + sep) || !path.endsWith(".rs")) continue;
      if (acceptsAnyError(readFileSync(path, "utf8"), Number(line), Number(column))) {
        const rel = relative(root, path);
        legacyFindings.set(row, { name, file: rel, line: Number(line) });
        addFinding(
          makeFinding({
            id: `pre_program_rejection:${name}:${rel}:${line}:AlreadyProcessed`,
            kind: "pre_program_rejection",
            confidence: "confirmed",
            test: name,
            file: rel,
            line: Number(line),
            observed: "AlreadyProcessed (no program invoked)",
            expected_hint: "Program error or explicit TransactionError::AlreadyProcessed assertion",
            suggested_fix: duplicateFix,
            message: `${name} accepted any error. LiteSVM returned AlreadyProcessed before any program ran.`,
          }),
        );
      }
      continue;
    }

    const parts = row.split("\t");
    const kind = parts[0];

    if (kind === "program") {
      if (parts.length !== 5 || !/^[a-f0-9]{64}$/.test(parts[3]) || !/^\d+$/.test(parts[4])) {
        throw Error("Invalid LiteSVM event.");
      }
      const [, , programId, sha256, bytesStr] = parts;
      userProgramIds.add(programId);
      const key = `${programId}\t${sha256}`;
      if (!programsByKey.has(key)) {
        programsByKey.set(key, { program_id: programId, sha256, bytes: Number(bytesStr) });
      }
      continue;
    }

    if (kind === "cpi") {
      // Support 7-column (with caller) and 6-column (legacy/synthetic) cpi rows.
      if (parts.length !== 7 && parts.length !== 6) throw Error("Invalid LiteSVM event.");
      const hasCaller = parts.length === 7;
      const testName = parts[1];
      const caller = hasCaller ? parts[2] : "";
      const callee = hasCaller ? parts[3] : parts[2];
      const stackStr = hasCaller ? parts[4] : parts[3];
      const sigStr = hasCaller ? parts[5] : parts[4];
      const wrStr = hasCaller ? parts[6] : parts[5];
      if (!/^\d+$/.test(stackStr) || !/^\d+$/.test(sigStr) || !/^\d+$/.test(wrStr)) {
        throw Error("Invalid LiteSVM event.");
      }
      // Exclude self-CPIs (e.g., Anchor/Pinocchio event-authority self-invocations).
      if (caller && caller === callee) continue;
      const key = `${testName}\t${callee}`;
      const prev = cpiByKey.get(key) ?? {
        test: testName,
        caller: caller || null,
        callee,
        max_stack_height: 0,
        max_signers: 0,
        max_writables: 0,
        calls: 0,
      };
      prev.max_stack_height = Math.max(prev.max_stack_height, Number(stackStr));
      prev.max_signers = Math.max(prev.max_signers, Number(sigStr));
      prev.max_writables = Math.max(prev.max_writables, Number(wrStr));
      prev.calls += 1;
      cpiByKey.set(key, prev);
      continue;
    }

    if (kind === "tx") {
      // Support both 9-column and 10-column tx rows cleanly.
      if ((parts.length !== 10 && parts.length !== 9) || !["ok", "err"].includes(parts[2]) || !["0", "1"].includes(parts[3])) {
        throw Error("Invalid LiteSVM event.");
      }
      totalTx++;
      const testName = parts[1];
      const status = parts[2];
      const reachedProgram = parts[3] === "1";
      const errorText = parts[4];
      const failedProg = parts[5];
      const invokedList = parts.length === 10 ? parts[6] : failedProg;
      const file = parts.length === 10 ? parts[7] : parts[6];
      const lineStr = parts.length === 10 ? parts[8] : parts[7];
      const colStr = parts.length === 10 ? parts[9] : parts[8];

      const invokedPrograms = invokedList ? invokedList.split(",").filter(Boolean) : [];
      for (const progId of invokedPrograms) bumpProgramStat(progId, status === "ok");

      if (status === "ok") continue;
      failedTx++;
      if (errorText === "AlreadyProcessed") duplicates++;
      if (!reachedProgram) preProgramRejections++;

      const errorName = decodeErrorCode(errorText, errorCodes);

      let broadSite = null;
      let resolvedFile = null;
      try {
        const candidate = realpathSync(resolve(root, file));
        if (candidate.startsWith(root + sep) && candidate.endsWith(".rs")) {
          resolvedFile = candidate;
          if (acceptsAnyError(rustCache.get(candidate) ?? readFileSync(candidate, "utf8"), Number(lineStr), Number(colStr))) {
            broadSite = { file: relative(root, candidate), line: Number(lineStr) };
          }
        }
      } catch {
        // caller file outside workspace
      }
      if (!broadSite) {
        broadSite = findTestBroadAssertion(testName, root, rustCache);
      }

      const failProg = failedProg || invokedPrograms[0] || null;
      const failKey = `${testName}\t${errorText}\t${reachedProgram ? 1 : 0}`;
      if (failuresByKey.has(failKey)) {
        // Multiple calls can share an error in a single receipt row.
        assertedFailures.delete(failuresByKey.get(failKey));
      } else {
        const failure = {
          test: testName,
          error: errorText,
          error_name: errorName,
          program_id: failProg,
          invoked_programs: invokedPrograms,
          reached_program: reachedProgram,
          broad_assertion: Boolean(broadSite),
          file: broadSite?.file ?? (resolvedFile ? relative(root, resolvedFile) : null),
          line: broadSite?.line ?? (resolvedFile ? Number(lineStr) : null),
        };
        failuresByKey.set(failKey, failure);
        if (reachedProgram && !broadSite && resolvedFile && checksProgramError(
          rustCache.get(resolvedFile) ?? "", Number(lineStr), Number(colStr), errorText, errorName,
        )) assertedFailures.add(failure);
      }

      if (!reachedProgram && broadSite) {
        legacyFindings.set(`${testName}\t${broadSite.file}\t${broadSite.line}\t${errorText}`, {
          name: testName,
          file: broadSite.file,
          line: broadSite.line,
        });
        addFinding(
          makeFinding({
            id: `pre_program_rejection:${testName}:${broadSite.file}:${broadSite.line}:${errorText}`,
            kind: "pre_program_rejection",
            confidence: "confirmed",
            test: testName,
            file: broadSite.file,
            line: broadSite.line,
            observed: `${errorText} (no program invoked)`,
            expected_hint: `Program error or explicit assertion on ${errorText}`,
            suggested_fix:
              errorText === "AlreadyProcessed"
                ? duplicateFix
                : `Fix transaction setup so the program runs, or assert ${errorText} explicitly if a pre-execution rejection is intended.`,
            message: `${testName} accepted any error, and LiteSVM returned ${errorText} before any program ran.`,
          }),
        );
      } else if (reachedProgram && broadSite) {
        const decoded = errorName ? ` (${errorName})` : "";
        addFinding(
          makeFinding({
            id: `broad_error_assertion:${testName}:${broadSite.file}:${broadSite.line}:${errorText}`,
            kind: "broad_error_assertion",
            confidence: "observation",
            test: testName,
            file: broadSite.file,
            line: broadSite.line,
            observed: `${errorText}${decoded}`,
            expected_hint: "Specific error variant or custom error code",
            suggested_fix: `Replace bare .is_err() in ${testName} with an explicit assertion on the expected error code so an unintended error cannot pass silently.`,
            message: `${testName} accepts any error via .is_err() and observed ${errorText}${decoded}.`,
          }),
        );
      }
      continue;
    }

    throw Error("Invalid LiteSVM event.");
  }

  // Filter CPI privilege records to user-loaded programs (excludes System / SPL builtins).
  const cpiPrivileges = [...cpiByKey.values()]
    .filter((c) => userProgramIds.has(c.callee))
    .sort((a, b) => a.test.localeCompare(b.test) || a.callee.localeCompare(b.callee));

  for (const cpi of cpiPrivileges) {
    if (cpi.max_signers > 0 && DOWNGRADE_TEST_RE.test(cpi.test)) {
      addFinding(
        makeFinding({
          id: `cpi_privilege_leak:${cpi.test}:${cpi.callee}`,
          kind: "cpi_privilege_leak",
          confidence: "confirmed",
          test: cpi.test,
          observed: `CPI to ${cpi.callee} passed ${cpi.max_signers} signer(s) and ${cpi.max_writables} writable account(s)`,
          expected_hint: "0 signer accounts forwarded across CPI",
          suggested_fix:
            "Strip is_signer and is_writable on CPI InstructionAccount entries before invoking the external program, and assert !acc.is_signer() && !acc.is_writable() inside the test callee.",
          message: `${cpi.test} indicates signer downgrade, yet CPI to ${cpi.callee} forwarded ${cpi.max_signers} signer(s) and ${cpi.max_writables} writable account(s).`,
        }),
      );
    } else if (cpi.max_signers > 0) {
      addFinding(
        makeFinding({
          id: `cpi_signer_forwarded:${cpi.test}:${cpi.callee}`,
          kind: "cpi_signer_forwarded",
          confidence: "observation",
          test: cpi.test,
          observed: `CPI to ${cpi.callee} passed ${cpi.max_signers} signer(s) and ${cpi.max_writables} writable account(s)`,
          expected_hint: "Verify whether forwarding signer privileges to this callee is intentional",
          suggested_fix: `Confirm whether ${cpi.callee} requires signer accounts during ${cpi.test}; downgrade InstructionAccount flags if not.`,
          message: `${cpi.test} forwarded ${cpi.max_signers} signer(s) across CPI to user program ${cpi.callee}.`,
        }),
      );
    }
  }

  const programs = [...programsByKey.values()]
    .map((p) => {
      const s = programStats.get(p.program_id) ?? { invoked_tx_count: 0, succeeded_tx_count: 0, failed_tx_count: 0 };
      return {
        ...p,
        loaded: true,
        invoked: s.invoked_tx_count > 0,
        invoked_tx_count: s.invoked_tx_count,
        succeeded_tx_count: s.succeeded_tx_count,
        failed_tx_count: s.failed_tx_count,
      };
    })
    .sort((a, b) => a.program_id.localeCompare(b.program_id) || a.sha256.localeCompare(b.sha256));

  // Distinguish loaded vs invoked for the target deploy binary.
  let binaryCheck = null;
  if (options.soSha256) {
    const targetSha = options.soSha256.toLowerCase();
    const matching = programs.filter((p) => p.sha256 === targetSha);
    const loaded = matching.length > 0;
    const invokedTxCount = matching.reduce((sum, p) => sum + p.invoked_tx_count, 0);
    const succeededTxCount = matching.reduce((sum, p) => sum + p.succeeded_tx_count, 0);
    const failedTxCount = matching.reduce((sum, p) => sum + p.failed_tx_count, 0);
    const invoked = invokedTxCount > 0;
    const status = !loaded ? "not_loaded" : invoked ? "loaded_and_invoked" : "loaded_not_invoked";
    binaryCheck = {
      expected_sha256: targetSha,
      status,
      loaded,
      invoked,
      invoked_tx_count: invokedTxCount,
      succeeded_tx_count: succeededTxCount,
      failed_tx_count: failedTxCount,
      tested_sha256s: [...new Set(programs.map((p) => p.sha256))],
    };
    if (!loaded) {
      addFinding(
        makeFinding({
          id: `binary_not_loaded:${targetSha}`,
          kind: "binary_not_loaded",
          confidence: "confirmed",
          file: options.soLabel ?? null,
          observed: programs.length
            ? `Loaded SHA-256(s): ${binaryCheck.tested_sha256s.map((h) => h.slice(0, 12)).join(", ")}`
            : "No user .so binaries loaded by LiteSVM",
          expected_hint: `Target binary ${targetSha.slice(0, 12)} loaded in tests`,
          suggested_fix:
            "Rebuild and point the test harness at the freshly built deploy binary (or update stale committed test fixtures) before deploying.",
          message: `Deploy binary ${targetSha.slice(0, 12)} was never loaded by LiteSVM tests.`,
        }),
      );
    } else if (!invoked) {
      addFinding(
        makeFinding({
          id: `binary_not_invoked:${targetSha}`,
          kind: "binary_not_invoked",
          confidence: "confirmed",
          file: options.soLabel ?? null,
          observed: `Binary ${targetSha.slice(0, 12)} was loaded via add_program, but 0 transactions invoked it`,
          expected_hint: "At least one transaction invoking the target program",
          suggested_fix: "Add or enable a test that actually sends a transaction targeting this program ID.",
          message: `Deploy binary ${targetSha.slice(0, 12)} was loaded by LiteSVM, but no observed transaction invoked it.`,
        }),
      );
    }
  }

  return {
    duplicates,
    total_tx: totalTx,
    failed_tx: failedTx,
    pre_program_rejections: preProgramRejections,
    programs,
    binary_check: binaryCheck,
    failures: [...failuresByKey.values()].sort((a, b) => a.test.localeCompare(b.test) || a.error.localeCompare(b.error)),
    assertedFailures,
    cpi_privileges: cpiPrivileges,
    // Legacy `.findings` array kept for backwards compatibility with pre-program broad assertions.
    findings: [...legacyFindings.values()],
    all_findings: [...findingsById.values()],
  };
}

function isDuplicateRepair(base, head, before, after, assertedFailures) {
  if (before.length !== 1 || after.length !== 1 || !assertedFailures?.has(after[0])) return false;
  const [prior] = before;
  const [current] = after;
  if (!prior.test || prior.test === "unnamed" || prior.file !== current.file ||
      prior.error !== "AlreadyProcessed" || prior.reached_program !== false || !prior.broad_assertion) return false;

  const related = (base.findings ?? []).filter(f => f.test === prior.test && f.kind === "pre_program_rejection");
  if (related.length !== 1 || related[0].confidence !== "confirmed" ||
      related[0].file !== prior.file || related[0].line !== prior.line || !related[0].id.endsWith(":AlreadyProcessed")) return false;

  const loaded = p => p.loaded && p.program_id === current.program_id;
  return current.invoked_programs.length === 1 && current.invoked_programs[0] === current.program_id &&
    base.programs?.some(loaded) && head.programs.some(loaded);
}

/** Compare a baseline receipt against a new receipt. Labels findings introduced/existing/fixed. */
export function diffReceipts(base, head, assertedFailures) {
  const regressions = [];

  const baseFailures = new Map();
  for (const f of base?.failures ?? []) {
    const list = baseFailures.get(f.test) ?? [];
    list.push(f);
    baseFailures.set(f.test, list);
  }
  const headFailures = new Map();
  for (const f of head?.failures ?? []) {
    const list = headFailures.get(f.test) ?? [];
    list.push(f);
    headFailures.set(f.test, list);
  }
  for (const [testName, bList] of baseFailures) {
    const hList = headFailures.get(testName);
    if (!hList) continue;
    if (isDuplicateRepair(base, head, bList, hList, assertedFailures)) continue;
    const bErrors = [...new Set(bList.map((x) => `${x.reached_program ? "program" : "runtime"}:${x.error}`))].sort();
    const hErrors = [...new Set(hList.map((x) => `${x.reached_program ? "program" : "runtime"}:${x.error}`))].sort();
    if (bErrors.join(",") !== hErrors.join(",")) {
      regressions.push(
        makeFinding({
          id: `refusal_drift:${testName}:${bErrors.join(",")}=>${hErrors.join(",")}`,
          kind: "refusal_drift",
          confidence: "confirmed",
          regression: "introduced",
          test: testName,
          file: hList[0]?.file ?? null,
          line: hList[0]?.line ?? null,
          observed: hErrors.join(", "),
          expected_hint: bErrors.join(", "),
          suggested_fix: `Check why ${testName} changed refusal from [${bErrors.join(", ")}] to [${hErrors.join(", ")}] and assert the intended error explicitly.`,
          message: `${testName} changed failure outcome from [${bErrors.join(", ")}] to [${hErrors.join(", ")}].`,
        }),
      );
    }
  }

  const baseCpi = new Map((base?.cpi_privileges ?? []).map((c) => [`${c.test}\t${c.callee}`, c]));
  for (const c of head?.cpi_privileges ?? []) {
    const prev = baseCpi.get(`${c.test}\t${c.callee}`);
    if (!prev) continue;
    if ((prev.max_signers === 0 && c.max_signers > 0) || (prev.max_writables === 0 && c.max_writables > 0)) {
      regressions.push(
        makeFinding({
          id: `cpi_privilege_escalation:${c.test}:${c.callee}`,
          kind: "cpi_privilege_escalation",
          confidence: "confirmed",
          regression: "introduced",
          test: c.test,
          observed: `signers=${c.max_signers}, writables=${c.max_writables}`,
          expected_hint: `signers=${prev.max_signers}, writables=${prev.max_writables}`,
          suggested_fix: `Restore least-privilege InstructionAccount flags on the CPI to ${c.callee} during ${c.test}.`,
          message: `${c.test} CPI to ${c.callee} escalated privileges from (signers=${prev.max_signers}, writables=${prev.max_writables}) to (signers=${c.max_signers}, writables=${c.max_writables}).`,
        }),
      );
    }
  }

  const baseSkipped = new Set((base?.tests?.skipped_targets ?? []).map((t) => `${t.package}:${t.name}`));
  for (const t of head?.tests?.skipped_targets ?? []) {
    if (!baseSkipped.has(`${t.package}:${t.name}`)) {
      regressions.push(
        makeFinding({
          id: `test_coverage_regression:skipped:${t.package}:${t.name}`,
          kind: "test_coverage_regression",
          confidence: "confirmed",
          regression: "introduced",
          test: `${t.package}::${t.name}`,
          observed: `Skipped [[test]] target ${t.package}/${t.name}`,
          expected_hint: "Target executed on baseline",
          suggested_fix: t.required_features.length
            ? `Pass --features ${t.required_features.join(",")} so ${t.package}/${t.name} executes again.`
            : `Ensure cargo test runs ${t.package}/${t.name}.`,
          message: `Test target ${t.package}/${t.name} ran on baseline but was skipped in this run.`,
        }),
      );
    }
  }
  if ((head?.tests?.ignored ?? 0) > (base?.tests?.ignored ?? 0)) {
    regressions.push(
      makeFinding({
        id: `test_coverage_regression:ignored:${base.tests.ignored}=>${head.tests.ignored}`,
        kind: "test_coverage_regression",
        confidence: "confirmed",
        regression: "introduced",
        observed: `${head.tests.ignored} ignored test(s)`,
        expected_hint: `${base.tests.ignored} ignored test(s) on baseline`,
        suggested_fix: "Re-enable newly ignored tests or document and update the approved baseline.",
        message: `Ignored test count increased from ${base.tests.ignored} to ${head.tests.ignored}.`,
      }),
    );
  }

  return regressions;
}

// Keep v1 IDs and source locations intact. Only assertion IDs encode a mutable line.
function comparisonKey(f) {
  if (f.kind !== "pre_program_rejection" && f.kind !== "broad_error_assertion") return f.id;
  const prefix = `${f.kind}:${f.test}:${f.file}:`;
  return f.id.replace(prefix + f.line + ":", prefix);
}

export function buildReceipt(obs, manifest, { litesvmVersion = null, baseReceipt = null } = {}) {
  const manifestFindings = [];
  for (const t of manifest?.skipped_targets ?? []) {
    const feat = t.required_features.length ? ` (requires features: ${t.required_features.join(", ")})` : "";
    manifestFindings.push(
      makeFinding({
        id: `skipped_test_target:${t.package}:${t.name}`,
        kind: "skipped_test_target",
        confidence: "observation",
        test: `${t.package}::${t.name}`,
        observed: `[[test]] target ${t.package}/${t.name} did not run${feat}`,
        expected_hint: t.required_features.length
          ? `Pass --features ${t.required_features.join(",")} if this target should run here`
          : "Verify whether this target is intentionally excluded from this job",
        suggested_fix: t.required_features.length
          ? `Run cargo test with --features ${t.required_features.join(",")} to execute ${t.package}/${t.name}.`
          : `Include ${t.package}/${t.name} in cargo test if it should run in this workflow.`,
        message: `Cargo [[test]] target ${t.package}/${t.name} did not execute${feat}.`,
      }),
    );
  }

  const headRaw = [...(obs?.all_findings ?? []), ...manifestFindings];
  const provisional = {
    schema: "0tx.litesvm.receipt.v1",
    litesvm_version: litesvmVersion,
    programs: obs?.programs ?? [],
    binary_check: obs?.binary_check ?? null,
    tests: manifest ?? null,
    transactions: obs
      ? {
          total: obs.total_tx,
          failed: obs.failed_tx,
          duplicates: obs.duplicates,
          pre_program_rejections: obs.pre_program_rejections,
        }
      : null,
    failures: obs?.failures ?? [],
    cpi_privileges: obs?.cpi_privileges ?? [],
    findings: headRaw,
    fixed: [],
  };

  let findings = headRaw;
  let fixed = [];
  if (baseReceipt) {
    // Reserve exact matches before pairing moved assertions one to one.
    const exact = new Set(headRaw.map((f) => f.id));
    const prior = baseReceipt.findings ?? [];
    const baseIds = new Set(prior.map((f) => f.id));
    const unmatched = new Map();
    for (const f of prior) {
      if (exact.has(f.id)) continue;
      const key = comparisonKey(f);
      if (!unmatched.has(key)) unmatched.set(key, []);
      unmatched.get(key).push(f);
    }
    const diffRegressions = diffReceipts(baseReceipt, provisional, obs?.assertedFailures);
    const tagged = headRaw.map((f) => {
      const match = baseIds.has(f.id) || unmatched.get(comparisonKey(f))?.pop();
      return { ...f, regression: match ? "existing" : "introduced" };
    });
    const seen = new Set(tagged.map((f) => f.id));
    for (const r of diffRegressions) {
      if (!seen.has(r.id)) {
        tagged.push(r);
        seen.add(r.id);
      }
    }
    findings = tagged;
    fixed = [...unmatched.values()].flat().map((f) => ({ ...f, regression: "fixed" }));
  }

  const confirmed = findings.filter((f) => f.confidence === "confirmed");
  const observations = findings.filter((f) => f.confidence !== "confirmed");
  const introduced = findings.filter((f) => f.regression === "introduced");
  const existing = findings.filter((f) => f.regression === "existing");
  const blocking = baseReceipt
    ? confirmed.filter((f) => f.regression === "introduced")
    : confirmed;

  const status = blocking.length
    ? "confirmed_issues"
    : observations.length || confirmed.length
      ? "observations"
      : "clean";

  return {
    ...provisional,
    has_baseline: Boolean(baseReceipt),
    findings,
    fixed,
    summary: {
      status,
      confirmed_count: confirmed.length,
      observation_count: observations.length,
      introduced_count: introduced.length,
      fixed_count: fixed.length,
      existing_count: existing.length,
      blocking_count: blocking.length,
    },
  };
}

function primaryHeadline(finding, hasBaseline) {
  if (finding.kind === "pre_program_rejection") {
    return hasBaseline ? "A new failure was accepted before the program ran" : "A passing test accepted a failure before the program ran";
  }
  if (finding.kind === "binary_not_loaded") return "The deploy binary was never loaded by the tests";
  if (finding.kind === "binary_not_invoked") return "The deploy binary was loaded but never invoked";
  if (finding.kind === "cpi_privilege_leak" || finding.kind === "cpi_privilege_escalation") {
    return hasBaseline ? "This PR forwarded extra CPI privileges" : "A downgrade test still forwarded CPI signer privileges";
  }
  if (finding.kind === "refusal_drift") return "This PR changed why a negative test failed";
  if (finding.kind === "test_coverage_regression") return "This PR reduced executed test coverage";
  if (finding.kind === "broad_error_assertion") return "Tests passed · broad error assertions observed";
  if (finding.kind === "skipped_test_target") return "Tests passed · some Cargo test targets did not run";
  return "Tests passed · runtime observations recorded";
}

function summarizeReceipt(receipt) {
  const findings = receipt.findings;
  const confirmed = findings.filter((f) => f.confidence === "confirmed");
  const observations = findings.filter((f) => f.confidence !== "confirmed");
  const existing = findings.filter((f) => f.regression === "existing");
  const active = (items) => receipt.has_baseline ? items.filter((f) => f.regression === "introduced") : items;
  return { confirmed, observations, existing, fixed: receipt.fixed, blocking: active(confirmed), review: active(observations) };
}

export function formatReceiptTerminal(receipt, strict) {
  const { summary, tests, transactions, binary_check: binary } = receipt;
  const { existing, fixed, blocking, review } = summarizeReceipt(receipt);
  const decision = summary.blocking_count ? (strict ? "FAIL" : "WARN") : "PASS";
  const title = blocking.length ? primaryHeadline(blocking[0], receipt.has_baseline) : "";
  const lines = [[transactions ? "LiteSVM" : "Manifest only", decision, title].filter(Boolean).join(" · ")];
  const plain = (value) => stripVTControlCharacters(String(value)).replace(/[\x00-\x1f\x7f-\x9f]+/g, " ").slice(0, 300);
  function section(label, items, action) {
    if (!items.length) return;
    lines.push("", label + " (" + items.length + ")");
    for (const f of items.slice(0, 5)) {
      const loc = f.file ? f.file + (f.line ? ":" + f.line : "") + " · " : "";
      lines.push("  " + plain(loc + f.message));
      if (action && f.suggested_fix) lines.push("  " + action + " · " + plain(f.suggested_fix));
    }
    if (items.length > 5) lines.push("  Use --receipt to see all findings.");
  }
  section("Confirmed issues", blocking, "Fix");
  section("Observations", review, blocking.length ? null : "Check");
  section("Resolved", fixed);
  section("Existing on baseline", existing);
  if (lines.length > 1) lines.push("");
  if (receipt.has_baseline) lines.push(`Baseline · ${summary.introduced_count} new, ${fixed.length} fixed, ${existing.length} existing`);
  if (binary) lines.push(`Binary · ${binary.expected_sha256.slice(0, 12)} ${binary.status.replaceAll("_", " ")}`);

  const counts = [];
  if (tests) counts.push(`${tests.passed} passed${tests.ignored ? ", " + tests.ignored + " ignored" : ""}`);
  if (tests?.declared_test_targets) counts.push(`${tests.executed_test_targets}/${tests.declared_test_targets} test targets`);
  if (transactions) counts.push(`${transactions.total} transactions observed, ${transactions.pre_program_rejections} rejected before execution`);
  if (counts.length) lines.push(counts.join(" · "));
  return lines.join("\n");
}

function emitReceiptSummary(receipt, root, opts) {
  if (opts.receiptPath) writeFileSync(resolve(opts.receiptPath), JSON.stringify(receipt, null, 2) + "\n");
  const github = process.env.GITHUB_ACTIONS === "true";
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  const markdown = github || summaryPath ? formatReceiptMarkdown(receipt, root, opts.strict) : null;
  console.log(github ? markdown : formatReceiptTerminal(receipt, opts.strict));
  if (summaryPath) appendFileSync(summaryPath, markdown);
  return opts.strict && receipt.summary.blocking_count > 0 ? 2 : 0;
}

/**
 * Render a minimal, scannable Markdown summary:
 * one clear headline, one plain-English explanation, one actionable fix, technical details collapsed.
 */
export function formatReceiptMarkdown(receipt, root, strict) {
  const safe = (v) => String(v ?? "").replace(/[^a-zA-Z0-9_.:/()[\], =+\-|!&'"]/g, "_").slice(0, 260);
  const locOf = (f) => (f.file ? `\`${safe(f.file)}${f.line ? `:${f.line}` : ""}\`` : f.test ? `\`${safe(f.test)}\`` : "");

  const { confirmed, observations, existing, fixed, blocking, review } = summarizeReceipt(receipt);
  const primary = blocking[0] ?? review[0];

  const lines = [];
  if (primary) {
    const icon = primary.confidence === "confirmed" ? "⚠️" : "ℹ️";
    lines.push(`### ${icon} ${primaryHeadline(primary, receipt.has_baseline)}`, "");
    lines.push(safe(primary.message), "");
    const loc = locOf(primary);
    const label = primary.confidence === "confirmed" ? "**Fix**" : "**Check**";
    lines.push(`${label}${loc ? ` ${loc} —` : ""} ${safe(primary.suggested_fix)}`);
  } else if (receipt.has_baseline && confirmed.length) {
    lines.push("### No new LiteSVM findings", "");
    lines.push(`${confirmed.length} confirmed issue${confirmed.length === 1 ? " remains" : "s remain"} from the baseline.`);
  } else if (receipt.has_baseline && fixed.length) {
    const firstFix = fixed[0];
    lines.push("### ✅ This PR resolved a prior test-integrity finding", "");
    lines.push(`Resolved: ${safe(firstFix.message)} (${fixed.length} finding${fixed.length === 1 ? "" : "s"} resolved vs. baseline).`);
  } else if (!receipt.transactions) {
    lines.push("### Cargo test targets checked", "", "Manifest only. No LiteSVM transactions were traced.");
  } else {
    lines.push("### ✅ LiteSVM execution check passed", "");
    if (receipt.binary_check?.status === "loaded_and_invoked") {
      const b = receipt.binary_check;
      lines.push(
        `Deploy binary \`${b.expected_sha256.slice(0, 12)}\` was loaded and invoked in ${b.invoked_tx_count} transaction${b.invoked_tx_count === 1 ? "" : "s"} (${b.succeeded_tx_count} succeeded, ${b.failed_tx_count} failed), with no confirmed issues.`,
      );
    } else {
      lines.push("No confirmed issues were detected in the observed transactions.");
    }
  }

  // Emit GitHub annotations only for confirmed issues with file locations.
  if (process.env.GITHUB_ACTIONS === "true") {
    const workspace = process.env.GITHUB_WORKSPACE || root;
    const checkout = existsSync(workspace) ? realpathSync(workspace) : workspace;
    for (const f of blocking.slice(0, 10)) {
      if (!f.file) continue;
      const ghPath = relative(checkout, join(root, f.file));
      const lineArg = f.line ? `,line=${f.line}` : "";
      console.log(`::${strict ? "error" : "warning"} file=${safe(ghPath)}${lineArg}::${safe(f.message)}`);
    }
  }

  // Collapse all technical details, additional findings, existing baseline items and binary stats.
  const summaryBits = [];
  if (receipt.litesvm_version) summaryBits.push(`LiteSVM ${safe(receipt.litesvm_version)}`);
  if (receipt.tests) {
    const t = receipt.tests;
    summaryBits.push(`${t.passed} passed${t.ignored ? `, ${t.ignored} ignored` : ""}`);
    if (t.declared_test_targets) summaryBits.push(`${t.executed_test_targets}/${t.declared_test_targets} [[test]] targets`);
  }
  if (receipt.summary.confirmed_count) summaryBits.push(`${receipt.summary.confirmed_count} confirmed`);
  if (receipt.summary.observation_count) summaryBits.push(`${receipt.summary.observation_count} observation${receipt.summary.observation_count === 1 ? "" : "s"}`);
  if (receipt.has_baseline) {
    summaryBits.push(`${receipt.summary.introduced_count} new, ${fixed.length} fixed, ${existing.length} existing`);
  }

  lines.push("", "<details>", `<summary>Technical receipt · ${summaryBits.join(" · ") || "details"}</summary>`, "");

  if (receipt.transactions) {
    const tx = receipt.transactions;
    lines.push(`- **Transactions observed:** ${tx.total} total · ${tx.failed} failed · ${tx.pre_program_rejections} rejected before any program ran`);
  }
  if (receipt.binary_check) {
    const b = receipt.binary_check;
    lines.push(`- **Deploy binary \`${b.expected_sha256.slice(0, 12)}\`:** ${b.status} (${b.invoked_tx_count} tx: ${b.succeeded_tx_count} ok, ${b.failed_tx_count} err)`);
  }
  if (receipt.programs.length) {
    for (const p of receipt.programs.slice(0, 8)) {
      const state = p.invoked ? `loaded + invoked (${p.invoked_tx_count} tx: ${p.succeeded_tx_count} ok, ${p.failed_tx_count} err)` : "loaded only (0 tx invoked)";
      lines.push(`- **Program \`${safe(p.program_id).slice(0, 12)}…\`** (\`${p.sha256.slice(0, 12)}\`, ${p.bytes} B): ${state}`);
    }
  }

  const listSection = (label, items) => {
    if (!items.length) return;
    lines.push("", `**${label}**`);
    for (const f of items.slice(0, 15)) {
      const loc = locOf(f);
      lines.push(`- ${loc ? `${loc} · ` : ""}${safe(f.message)}`);
    }
    if (items.length > 15) lines.push(`- …and ${items.length - 15} more`);
  };

  if (receipt.has_baseline) {
    listSection("Introduced in this PR", receipt.findings.filter((f) => f.regression === "introduced"));
    listSection("Resolved in this PR", fixed);
    listSection("Existing on baseline", existing);
  } else {
    listSection("Confirmed issues", confirmed);
    listSection("Observations (review expected behavior)", observations);
  }

  lines.push("", "</details>");
  if (strict && receipt.summary.blocking_count > 0) lines.push("", "**Strict check failed.**");
  return lines.join("\n") + "\n";
}

function parseCliArgs(argv) {
  const opts = { strict: false, manifestOnly: false, cargoArgs: [] };
  const sepIdx = argv.indexOf("--");
  const own = sepIdx >= 0 ? argv.slice(0, sepIdx) : argv;
  if (sepIdx >= 0) opts.cargoArgs = argv.slice(sepIdx + 1);

  const paths = new Map([
    ["--so", "soPath"], ["--idl", "idlPath"], ["--receipt", "receiptPath"],
    ["--base", "basePath"], ["--cargo-output", "cargoOutputPath"],
  ]);
  for (let i = 0; i < own.length; i++) {
    const a = own[i];
    if (a === "--strict") opts.strict = true;
    else if (a === "--manifest-only") opts.manifestOnly = true;
    else if (paths.has(a)) {
      const path = own[++i];
      if (!path || path.startsWith("--")) throw Error(`${a} needs a file path. Run npx @0tx/cli litesvm --help.`);
      opts[paths.get(a)] = path;
    } else throw Error(`Unknown argument "${a}". Run npx @0tx/cli litesvm --help.`);
  }
  return opts;
}

function cargoMetadata({ manifestOnly, cargoArgs, strict }) {
  const args = ["metadata", manifestOnly ? "--no-deps" : "--locked", "--format-version=1"];
  if (cargoArgs.includes("--offline")) args.push("--offline");
  const result = spawnSync("cargo", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (result.error?.code === "ENOENT") throw Error("Cargo is required. Install Rust and put cargo on your PATH.");
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const reason = result.stderr.trim();
    if (/could not find .?Cargo\.toml/.test(reason)) {
      const hint = existsSync("anchor/Cargo.toml")
        ? `Try cd anchor && npx @0tx/cli litesvm${strict ? " --strict" : ""}`
        : "Run this command in your Rust workspace.";
      throw Error(`No Cargo.toml here or in a parent directory. ${hint}`);
    }
    if (/lock file|lockfile|Cargo\.lock/i.test(reason) && reason.includes("--locked")) {
      throw Error("Cargo.lock is missing or out of date. Generate or update it with Cargo, review the changes and retry.");
    }
    throw Error(reason || "Cargo could not read this workspace. Run cargo metadata for details.");
  }
  if (result.stderr) process.stderr.write(result.stderr);
  return JSON.parse(result.stdout);
}

function readBaseline(path) {
  try {
    const receipt = JSON.parse(readFileSync(path, "utf8"));
    if (receipt?.schema === "0tx.litesvm.receipt.v1" && Array.isArray(receipt.findings) &&
        receipt.findings.every(f => typeof f?.id === "string")) return receipt;
  } catch {
    // Missing, unreadable and malformed receipts all require a usable baseline.
  }
  throw Error(`Cannot use ${path} as a LiteSVM baseline. Save a receipt on the base revision with --receipt and retry.`);
}

function run() {
  const opts = parseCliArgs(process.argv.slice(2));
  const baseReceipt = opts.basePath ? readBaseline(opts.basePath) : null;
  const metadata = cargoMetadata(opts);

  if (opts.manifestOnly) {
    const root = realpathSync(metadata.workspace_root);
    let cargoOutput = "";
    if (opts.cargoOutputPath) {
      cargoOutput = readFileSync(resolve(opts.cargoOutputPath), "utf8");
    } else {
      const test = spawnSync("cargo", ["test", ...opts.cargoArgs], {
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
        stdio: ["inherit", "pipe", "pipe"],
      });
      if (test.stdout) process.stdout.write(test.stdout);
      if (test.stderr) process.stderr.write(test.stderr);
      if (test.status !== 0) throw Error("Cargo tests failed or were interrupted. No passing result.");
      cargoOutput = (test.stdout ?? "") + "\n" + (test.stderr ?? "");
    }
    const manifest = auditCargoManifest(metadata, cargoOutput, opts.cargoArgs);
    const receipt = buildReceipt(null, manifest, { baseReceipt });
    return emitReceiptSummary(receipt, root, opts);
  }

  const runtimes = metadata.packages.filter(
    (p) => p.name === "litesvm" && p.source === "registry+https://github.com/rust-lang/crates.io-index",
  );
  if (runtimes.length !== 1) {
    throw Error(runtimes.length
      ? `Found ${runtimes.length} versions of LiteSVM. Use a workspace locked to one crates.io version.`
      : "No crates.io LiteSVM dependency found. Use --manifest-only to check Cargo test targets without tracing execution.");
  }
  const [runtime] = runtimes;
  if (opts.soPath && !statSync(opts.soPath, { throwIfNoEntry: false })?.isFile()) {
    throw Error(`Cannot find program file ${opts.soPath}. Build it first or omit --so to skip binary verification.`);
  }
  const soSha256 = opts.soPath ? createHash("sha256").update(readFileSync(resolve(opts.soPath))).digest("hex") : null;

  const tmp = mkdtempSync(join(tmpdir(), "draft-litesvm-"));
  try {
    const copy = join(tmp, "litesvm");
    const events = join(tmp, "events");
    cpSync(dirname(runtime.manifest_path), copy, { recursive: true });
    const libPath = join(copy, "src/lib.rs");
    const innerIxPath = join(copy, "src/utils/inner_instructions.rs");
    const hasCallerIndex = existsSync(innerIxPath) && readFileSync(innerIxPath, "utf8").includes("get_index_of_caller");
    writeFileSync(libPath, instrumentLiteSvmSource(readFileSync(libPath, "utf8"), { hasCallerIndex }));
    writeFileSync(events, "");

    const cargoCmd = ["test", "--locked", "--config", `paths=${JSON.stringify([copy])}`, ...opts.cargoArgs];
    const test = spawnSync("cargo", cargoCmd, {
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["inherit", "pipe", "pipe"],
      env: { ...process.env, DRAFT_LITESVM_EVENTS: events },
    });
    if (test.stdout) process.stdout.write(test.stdout);
    if (test.stderr) process.stderr.write(test.stderr);
    if (test.status !== 0) throw Error("Cargo tests failed or were interrupted. No passing result.");

    const root = realpathSync(metadata.workspace_root);
    const cargoOutput = (test.stdout ?? "") + "\n" + (test.stderr ?? "");
    const manifest = auditCargoManifest(metadata, cargoOutput, opts.cargoArgs);
    const obs = readObservations(readFileSync(events, "utf8"), root, {
      idlPath: opts.idlPath ? resolve(opts.idlPath) : null,
      soSha256,
      soLabel: opts.soPath ?? null,
    });

    const receipt = buildReceipt(obs, manifest, { litesvmVersion: runtime.version, baseReceipt });
    return emitReceiptSummary(receipt, root, opts);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = run();
  } catch (error) {
    console.error("Draft LiteSVM check failed.", error.message);
    process.exitCode = 1;
  }
}
