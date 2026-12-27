import { execFileSync } from "node:child_process";

export function isTest(file) {
  return /^[\w./-]+$/.test(file) && !file.split("/").includes("..") &&
    /(?:^|\/)(?:__tests__|tests?)\/|[.-](?:test|spec)\./.test(file) && /\.[cm]?[jt]sx?$/.test(file);
}

// Compare declarations in committed blobs. A missing name alone cannot establish loss of runtime coverage.
async function declarations(file, source) {
  if (!file.endsWith(".rs")) return (await import("./check.mjs")).namedTests(file, source);
  // Preserve line numbers and ignore test-shaped text in comments and strings.
  const code = source.replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\/|r(#{0,255})"[\s\S]*?"\1|"(?:\\[\s\S]|[^"\\])*"/g,
    match => match.replace(/[^\n]/g, " "));
  const test = /^[ \t]*((?:#\[[^\]\n]*\]\s*)+)(?:pub\s+)?(?:async\s+)?fn\s+(\w+)\s*\(/gm;
  let line = 1, offset = 0;
  const tests = [];
  for (const m of code.matchAll(test)) {
    if (!/#\[(?:\w+::)*test(?:\([^\]]*\))?\]/.test(m[1]) || /#\[ignore\b/.test(m[1])) continue;
    line += source.slice(offset, m.index).split("\n").length - 1;
    offset = m.index;
    tests.push({ file, name: m[2], line });
  }
  return tests;
}

function unmatched(from, to) {
  const counts = new Map();
  for (const {name} of to) counts.set(name, (counts.get(name) ?? 0) + 1);
  return from.filter(({name}) => {
    if (!counts.get(name)) return true;
    counts.set(name, counts.get(name) - 1);
    return false;
  });
}

export async function removedTests(dir, base, head) {
  if (![base, head].every(sha => typeof sha === "string" && /^[a-f0-9]{40}$/.test(sha))) return null;
  const git = (...args) => execFileSync("git", args, { cwd:dir, encoding:"utf8",
    stdio:["ignore","pipe","ignore"], timeout:5000, maxBuffer:512 * 1024 });
  try {
    // GitHub's PR checkout is a merge commit. A custom checkout may instead be the PR head.
    const [tip, ...parents] = git("rev-list", "--parents", "-1", "HEAD").trim().split(" ");
    if (tip === head) base = git("merge-base", base, head).trim();
    else if (parents[0] !== base || parents[1] !== head || parents.length !== 2) return null;
    const diff = git("diff", "--relative", "--no-renames", "--no-ext-diff", "--name-status", "-z", base, tip, "--", ".").split("\0");
    const before = [], after = [];
    let files = 0;
    for (let i = 0; i < diff.length - 1; i += 2) {
      const status = diff[i], file = diff[i+1];
      if (!isTest(file) && !/^[\w./-]+\.rs$/.test(file)) continue;
      if (++files > 50 || !["A","M","D"].includes(status)) return null;
      const read = ref => declarations(file, git("cat-file", "blob", ref + ":./" + file));
      if (status !== "A") before.push(...await read(base));
      if (status !== "D") after.push(...await read(tip));
    }
    const focused = t => t.focused;
    const declared = t => !t.focused;
    return [...unmatched(before.filter(declared), after.filter(declared)),
      ...unmatched(after.filter(focused), before.filter(focused))];
  } catch {
    return null; // Missing history, oversized blobs or an unavailable parser are inconclusive.
  }
}

export const MAX_OUTCOMES = 64;

export function parseCoverage(raw) {
  if (typeof raw?.scope !== "string" || !/^[a-f0-9]{16}$/.test(raw.scope) || !Array.isArray(raw.paths) || !raw.paths.length ||
      raw.paths.length > MAX_OUTCOMES + 2 || !raw.paths.every(s => typeof s === "string" && /^(?:\*|[A-Za-z_]\w{0,63}):(ok|err)$/.test(s)) ||
      raw.paths.filter(s => !s.startsWith("*")).length > MAX_OUTCOMES) return;
  const baseline = {scope:raw.scope, paths:raw.paths};
  if (raw.overflow === true) baseline.overflow = true;
  if (Array.isArray(raw.missing) && raw.missing.length <= raw.paths.length && raw.missing.every(s => raw.paths.includes(s))) {
    baseline.missing = raw.missing;
  }
  return baseline;
}

// Keep the union across clean runs so repeating a PR push cannot erase an outstanding warning.
export function compareCoverage(previous, trace, eligible) {
  const prior = !trace || previous?.scope === trace.scope ? parseCoverage(previous) : undefined;
  const unchanged = {baseline:prior, missing:prior?.missing ?? [], carried:true};
  if (!eligible || !trace?.paths || !trace.rechecked || trace.partial) return unchanged;
  const paths = trace.paths;
  if (trace.overflow) {
    // A recorded outcome may have run after we stopped collecting names.
    return {...unchanged, baseline:{scope:trace.scope, paths:[...paths], ...prior, overflow:true}};
  }
  const base = prior?.paths ?? [];
  const absent = base.filter(path => !paths.has(path));
  // A call with no Anchor label could be the very instruction we are looking for.
  if (absent.some(path => !path.startsWith("*") && trace.unlabeled?.has(path.split(":")[1]))) {
    return {...unchanged, labelsMissing:true};
  }
  const missing = absent.filter(s => !s.startsWith("*") || !absent.some(p => !p.startsWith("*") && p.endsWith(s.slice(1))));
  const union = [...new Set([...base,...paths])];
  const named = union.filter(s => !s.startsWith("*"));
  const overflow = prior?.overflow || named.length > MAX_OUTCOMES;
  // Never let a later smaller suite silently establish a new, weaker baseline.
  const retained = overflow ? [...union.filter(s => s.startsWith("*")), ...named.slice(0, MAX_OUTCOMES)] : union;
  const baseline = parseCoverage({scope:trace.scope, paths:retained, overflow, missing:missing.length ? missing : undefined});
  return {baseline, missing};
}
