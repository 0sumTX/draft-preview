import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isTest } from "./coverage.mjs";
export { isTest };

// Use the workspace's locked parser in development. A standalone Action has no
// node_modules. Never resolve a compiler, plugins or tsconfig from the PR.
async function parser() {
  const local = new URL("../../apps/drip/node_modules/typescript/lib/typescript.js", import.meta.url);
  let bytes;
  if (existsSync(local)) {
    bytes = readFileSync(local);
  } else {
    const res = await fetch("https://cdn.jsdelivr.net/npm/typescript@5.9.3/lib/typescript.js",
      { signal: AbortSignal.timeout(30000) });
    assert(res.ok, "Could not download TypeScript 5.9.3");
    bytes = Buffer.from(await res.arrayBuffer());
  }
  assert.equal(createHash("sha256").update(bytes).digest("hex"),
    "3ae902c92cc44dace175c0e69e13a4b0899f6983c6121d76b9ab8dd5795e7675", "Could not verify TypeScript 5.9.3");
  const dir = mkdtempSync(join(tmpdir(), "draft-parser-"));
  try {
    const path = join(dir, "typescript.cjs");
    writeFileSync(path, bytes);
    return createRequire(import.meta.url)(path);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const ts = await parser();
const levels = ["processed", "confirmed", "finalized"];
// Number of arguments before the Kit config object.
const configIndex = new Map([
  ["getBalance", 1], ["getTokenAccountBalance", 1], ["getAccountInfo", 1],
  ["getEpochInfo", 0], ["getVoteAccounts", 0], ["getSlot", 0], ["getBlockHeight", 0],
]);

export function namedTests(file, source) {
  const src = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  assert(!src.parseDiagnostics.length, "Cannot compare invalid test source");
  const tests = [];
  visit(src, node => {
    if (!ts.isCallExpression(node)) return;
    if (methodOf(node) === "skip") return false;
    const only = methodOf(node) === "only";
    const fn = only ? node.expression.expression : node.expression;
    if (!ts.isIdentifier(fn) || !["test", "it", "describe", "suite"].includes(fn.text)) return;
    const [title, options] = node.arguments;
    if (!options || !ts.isStringLiteralLike(title)) return;
    const enabled = key => ts.isObjectLiteralExpression(options) && options.properties.some(p =>
      ts.isPropertyAssignment(p) && p.name.text === key && p.initializer.kind === ts.SyntaxKind.TrueKeyword);
    if (enabled("skip")) return false;
    const entry = {name:title.text, file, line:src.getLineAndCharacterOfPosition(node.getStart(src)).line + 1};
    if (only || enabled("only")) tests.push({...entry, focused:true});
    if (fn.text === "test" || fn.text === "it") tests.push(entry);
  });
  return tests;
}

function visit(node, fn) {
  if (fn(node) === false) return;
  ts.forEachChild(node, child => visit(child, fn));
}

function methodOf(node) {
  return ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
    ? node.expression.name.text : undefined;
}

// shortcut: one direct Kit call in a named test per literal loop. Expand this
// only with fixtures that distinguish a forwarded value from a shadowed one.
function inspect(loop, src) {
  let array = loop.expression.expression;
  while (ts.isParenthesizedExpression(array) || ts.isAsExpression(array)) array = array.expression;
  if (!ts.isArrayLiteralExpression(array) || !array.elements.every(ts.isStringLiteral)) return;
  const values = array.elements.map(e => e.text);
  if (values.length < 2 || new Set(values).size !== values.length || !values.every(v => levels.includes(v))) return;
  const cb = loop.arguments[0];
  if (!cb || !ts.isArrowFunction(cb) || cb.parameters.length !== 1 || !ts.isIdentifier(cb.parameters[0].name)) return;
  const variable = cb.parameters[0].name.text;
  const references = new Set();
  const calls = [];
  const titles = [];
  let tests = 0;
  visit(cb.body, n => {
    if (ts.isIdentifier(n) && n.text === variable) references.add(n);
    if (methodOf(n) === "send" && configIndex.has(methodOf(n.expression.expression))) calls.push(n.expression.expression);
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && ["it", "test"].includes(n.expression.text)) tests++;
  });
  if (tests !== 1 || calls.length !== 1) return;
  const call = calls[0];
  const method = methodOf(call);
  const index = configIndex.get(method);
  if (call.arguments.some(ts.isSpreadElement)) return;
  let named = false, runnable = false;
  for (let n = call.parent; n !== cb; n = n.parent) {
    if (ts.isIfStatement(n) || ts.isConditionalExpression(n) || ts.isIterationStatement(n, false)) return;
    if (!ts.isFunctionLike(n)) continue;
    const owner = n.parent;
    if (!ts.isCallExpression(owner) || owner.arguments[1] !== n || !ts.isIdentifier(owner.expression)) return;
    const name = owner.expression.text;
    if (!["it", "test", "describe"].includes(name)) return;
    if (name !== "describe") runnable = true;
    const title = owner.arguments[0];
    titles.push(title.getText(src));
    if (ts.isTemplateExpression(title)) {
      for (const span of title.templateSpans) {
        if (ts.isIdentifier(span.expression) && span.expression.text === variable) {
          named = true;
          references.delete(span.expression);
        }
      }
    }
  }
  if (!named || !runnable) return;
  const config = call.arguments[index];
  if (config) {
    if (call.arguments.length !== index + 1 || !ts.isObjectLiteralExpression(config) || config.properties.length !== 1) return;
    const field = config.properties[0];
    if (field.name?.getText(src) !== "commitment") return;
    if (ts.isShorthandPropertyAssignment(field) && variable === "commitment") references.delete(field.name);
    else if (ts.isPropertyAssignment(field) && ts.isIdentifier(field.initializer) && field.initializer.text === variable) {
      references.delete(field.name);
      references.delete(field.initializer);
    } else return;
  } else if (call.arguments.length !== index) return;
  if (references.size) return;
  const line = src.getLineAndCharacterOfPosition(call.expression.name.getStart(src)).line + 1;
  // A short example can show identifiers, never literals or arbitrary PR text.
  const args = call.arguments.slice(0, index);
  const simple = node => ts.isIdentifier(node) && /^[a-zA-Z_$][\w$]{0,30}$/.test(node.getText(src));
  let example;
  if (args.every(simple) && simple(cb.parameters[0].name)) {
    const names = args.map(arg => arg.getText(src));
    const option = variable === "commitment" ? variable : "commitment: " + variable;
    const show = params => method + "(" + params.join(", ") + ")";
    example = [show(names), show([...names, "{ " + option + " }"])];
  }
  return { method, line, values, example, forwarded: Boolean(config), key: JSON.stringify([method, titles, values]) };
}

function groups(file, source) {
  const found = [];
  if (!source.includes("forEach") || !source.includes("send")) return found;
  const src = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  assert(!src.parseDiagnostics.length, `Could not parse ${file}`);
  visit(src, node => {
    if (ts.isCallExpression(node) && (methodOf(node) === "skip" ||
      (ts.isIdentifier(node.expression) && ["xdescribe", "xit", "xtest"].includes(node.expression.text)))) return false;
    if (methodOf(node) !== "forEach") return;
    const group = inspect(node, src);
    if (group) found.push(group);
  });
  return found;
}

export function review(file, before, after) {
  const base = groups(file, before);
  const head = groups(file, after);
  const rows = [];
  for (const g of head) {
    const previous = base.filter(b => b.key === g.key);
    if (g.forwarded && (previous.length !== 1 || previous[0].forwarded || head.filter(h => h.key === g.key).length !== 1)) continue;
    rows.push({ file, line: g.line, method: g.method, values: g.values, example: g.example, fixed: g.forwarded });
  }
  return rows;
}

function headline(row) {
  const count = row.values.length;
  if (row.method === "getBalance" && row.values.includes("processed")) {
    return row.fixed
      ? ["The test now asks for the latest balance", "Before, the setting only changed the test name. Now it changes the request too."]
      : ["This test can miss a wrong balance", `One test should check the latest balance. All ${count} checks ask for the default balance.`];
  }
  return row.fixed
    ? [`Each \`${row.method}\` check now asks for the level it names`, "The setting now reaches the request."]
    : ["Only the test name changes", `All ${count} checks use the default confirmation level. Pass the selected level to \`${row.method}\`.`];
}

export function report(rows, url) {
  if (!rows.length) return "**Draft** · No current findings for supported commitment tests.";
  const link = ({ file, method, line }) => url
    ? `[\`${method}\` · line ${line}](${url}/${file}#L${line})`
    : `\`${method}\` (\`${file}:${line}\`)`;
  const lines = [];
  for (const fixed of [false, true]) {
    const subset = rows.filter(row => row.fixed === fixed);
    if (!subset.length) continue;
    const first = subset.find(r => r.method === "getBalance" && r.values.includes("processed")) ?? subset[0];
    const [title, explanation] = headline(first);
    lines.push(`### ${fixed ? "✅" : "⚠️"} ${title}`, "", explanation, "",
      (fixed ? "**Changed** " : "**Fix** ") + link(first), "");
    if (first.example) {
      const [before, after] = first.example;
      lines.push("\`\`\`diff", "- " + before, "+ " + after, "\`\`\`", "");
    }
    if (subset.length > 1) {
      const cases = subset.reduce((total, row) => total + row.values.length, 0);
      lines.push("<details>", `<summary>${cases} test cases across ${subset.length} calls</summary>`, "");
      const ordered = [first, ...subset.filter(row => row !== first)];
      for (const row of ordered.slice(0, 10)) {
        const names = levels.filter(l => row.values.includes(l)).map(l => "\`" + l + "\`");
        lines.push(`- ${link(row)} · ${names.join(" · ")}`);
      }
      if (ordered.length > 10) lines.push(`- ${ordered.length - 10} more calls`);
      lines.push("", "</details>", "");
    }
  }
  return [...lines, '<sub>Draft by <a href="https://0tx.io/">0tx.io</a> · Source review · No tests run</sub>'].join("\n");
}

export function checkLocal(base, repo) {
  assert(!repo || /^[\w.-]+\/[\w.-]+$/.test(repo), "Expected --repo owner/repository");
  const git = (...args) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 8 << 20 });
  const commit = ref => git("rev-parse", "--verify", "--end-of-options", ref + "^{commit}").trim();
  const head = commit("HEAD");
  const from = base && git("merge-base", commit(base), head).trim();
  const names = from ? git("diff", "--no-relative", "--no-renames", "--diff-filter=AM", "--name-only", "-z", from, head)
    : git("ls-tree", "--full-tree", "-rz", "--name-only", head);
  const rows = [];
  for (const file of names.split("\0").filter(isTest)) {
    const read = sha => git("cat-file", "blob", sha + ":" + file);
    const before = from && git("ls-tree", "--full-tree", from, "--", file) ? read(from) : "";
    rows.push(...review(file, before, read(head)));
  }
  return report(rows, repo && `https://github.com/${repo}/blob/${head}`);
}
