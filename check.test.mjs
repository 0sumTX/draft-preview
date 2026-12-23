import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { checkPullRequest, marker } from "./check-pr.mjs";
import { review, report } from "./check.mjs";

const file = "src/__tests__/balance.ts";
const before = `
  (['processed', 'confirmed', 'finalized'] as Commitment[]).forEach(commitment => {
    describe(\`with \${commitment}\`, () => {
      it("reads a balance", async () => {
        await rpc.getBalance(key).send();
      });
      it.todo("something else");
    });
  });
`;
const after = before.replace("(key)", "(key, { commitment })");
const change = (head, base = before) => review(file, base, head);

test("PR comments keep the warning, success emoji and highlighted diff", () => {
  const warning = report(change(before, ""));
  const fix = report(change(after));
  assert.match(warning, /^### ⚠️ /);
  assert.match(fix, /^### ✅ /);
  for (const md of [warning, fix]) {
    assert.match(md, /\x60\x60\x60diff\n- getBalance\(key\)\n\+ getBalance/);
  }
});

test("the warning names the missing input and links to the call", () => {
  const rows = change(before, "");
  assert.equal(rows.length, 1);
  const md = report(rows, "https://github.com/example/repo/blob/abc");
  assert.match(md, /miss a wrong balance/);
  assert.match(md, /latest balance.*3.*default/);
  assert.match(md, /- getBalance\(key\)\n\+ getBalance\(key, \{ commitment \}\)/);
  assert.match(md, /getBalance/);
  assert.match(md, /commitment/);
  assert.match(md, /getBalance.*line 5.*\/src\/__tests__\/balance.ts#L5/);
  assert.doesNotMatch(md, /passed|failed|replayed/i);
});

test("the main example fits the actual call and never quotes an argument value", () => {
  const slot = before.replace("getBalance(key)", "getSlot()").replaceAll("commitment", "level");
  const md = report(review("tests/slot.ts", "", slot));
  assert.match(md, /getSlot\(\{ commitment: level \}\)/);
  assert.doesNotMatch(md, /balance|lamport|replay/i);
  const other = before.replace("'processed', ", "").replace("key", "'private-value'");
  const fallback = report(change(other, ""));
  assert.doesNotMatch(fallback, /latest|private-value|\x60\x60\x60/);
  assert.match(fallback, /2.*default/);
});

test("a fix requires the same test to pass the loop value as commitment", () => {
  assert.equal(change(after).length, 1);
  assert.equal(change(after)[0].fixed, true);
  assert.equal(change(after.replace("{ commitment }", "{ commitment: commitment }"))[0].fixed, true);
  for (const unrelated of [
    "", before.replace("it(", "it.skip("), after.replace("reads a balance", "something else"),
    after.replace("getBalance", "getTokenAccountBalance"), after.replace("{ commitment }", "{ another: commitment }"),
    after.replace("{ commitment }", "{ commitment: 'processed' }"), after.replace("{ commitment }", "{ commitment, ...opts }"),
    after.replace("await rpc", "const commitment = 'processed'; await rpc"),
    before.replace("await rpc", "console.log(commitment); await rpc"),
    before.replace("await rpc", "const text = 'rpc.getBalance(key).send()'; //"),
    before.replace("'processed'", "'confirmed'"), before.replace("getBalance", "getVersion"),
    'describe.skip("skip", () => {' + before + '})',
    before.replace('await rpc', 'if (yes) await rpc'),
    before.replace("it(", "test.todo("), before.replace("describe(", "describe.skip("),
  ]) assert.deepEqual(change(unrelated), []);
  assert.deepEqual(change(after, ""), []);
});

test("one short summary covers different methods without claiming runtime coverage", () => {
  const rows = ["getBalance", "getEpochInfo", "getVoteAccounts"].flatMap(method => {
    const source = method === "getBalance" ? before : before.replace("getBalance(key)", method + "()");
    return review(file, source, source.replace(").send", (method === "getBalance" ? ", " : "") + "{ commitment }).send"));
  });
  const md = report(rows.reverse());
  assert.equal(rows.length, 3);
  assert.match(md, /now asks for the latest balance/);
  assert.match(md, /<details>[\s\S]*getEpochInfo/);
  assert.ok(md.indexOf("getBalance") < md.indexOf("<details>"));
  assert.match(md, /9 test cases/);
  assert.match(md, /processed.*confirmed.*finalized/);
  assert.match(md, /getVoteAccounts/);
  assert.doesNotMatch(md, /passed|failed|replayed/i);
});

test("check prints a PR body from committed tests only, without executing the project", t => {
  const cwd = mkdtempSync(join(tmpdir(), "draft-check-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const cli = fileURLToPath(new URL("./cli.mjs", import.meta.url));
  const run = (...args) => execFileSync(process.execPath, [cli, "check", ...args], { cwd, encoding: "utf8" });
  git("init", "-q");
  mkdirSync(join(cwd, "src/__tests__"), { recursive: true });
  for (const code of [before, after]) {
    writeFileSync(join(cwd, file), 'throw Error("never run me");\n' + code);
    git("add", file);
    git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "fixture");
    if (code === before) assert.match(run(), /getBalance/);
  }
  writeFileSync(join(cwd, file), before);
  const md = run("--base", "HEAD~1", "--repo", "example/repo");
  assert.match(md, new RegExp("example/repo/blob/" + git("rev-parse", "HEAD") + "/" + file + "#L6"));
  assert.match(md, /now/);
  assert.equal(execFileSync(process.execPath, [cli, "check", "--base", "HEAD~1", "--repo", "example/repo"],
    { cwd: join(cwd, "src"), encoding: "utf8" }), md);
  assert.doesNotMatch(run(), /getBalance/);
});

test("a fork PR gets one linked comment that updates on fix and retires on removal", async () => {
  const base = "a".repeat(40), head = "b".repeat(40);
  const pr = { number: 5, base: { sha: base }, head: { sha: head } };
  const comments = [
    { id: 1, user: { login: "contributor" }, body: marker },
    { id: 2, user: { login: "github-actions[bot]" }, body: "<!-- preview -->" },
  ];
  let files = [], source = before, current = head;
  const writes = [];
  const fetchImpl = async (url, options) => {
    const prefix = "https://api.github.com/repos/org/repo/";
    assert.ok(url.startsWith(prefix));
    const path = url.slice(prefix.length);
    if (path === `compare/${base}...${head}?per_page=1`) return Response.json({ files, merge_base_commit: { sha: base } });
    if (path === `contents/${file}?ref=${base}`) return new Response(before);
    if (path === `contents/${file}?ref=${head}`) return new Response(source);
    if (path === "pulls/5") return Response.json({ head: { sha: current } });
    if (path === "issues/5/comments?per_page=100&page=1") return Response.json(comments);
    assert.equal(path, comments.length === 2 ? "issues/5/comments" : "issues/comments/3");
    writes.push(options.method);
    const { body } = JSON.parse(options.body);
    comments[2] = { id: 3, user: { login: "github-actions[bot]" }, body };
    return Response.json(comments[2]);
  };
  const run = (comment = true) => checkPullRequest({ pr, repo: "org/repo", token: "fake", comment, fetchImpl });
  files = ["unrelated.rs", "../private.test.ts", "bad\n::error::evil.test.ts"].map(filename => ({ filename, status: "added" }));
  await run();
  files.push({ filename: file, status: "modified" });
  await run(false);
  assert.deepEqual(writes, []);
  await run();
  assert.ok(comments[2].body.startsWith(marker));
  assert.ok(comments[2].body.includes("https://github.com/org/repo/blob/" + head + "/" + file + "#L5"));
  assert.match(comments[2].body, /default/);
  source = after;
  await run();
  assert.match(comments[2].body, /now/);
  files = [];
  await run();
  assert.doesNotMatch(comments[2].body, /now|getBalance|fixed/i);
  current = "c".repeat(40);
  await run();
  assert.deepEqual(writes, ["POST", "PATCH", "PATCH"]);
});

test("incomplete comparisons never claim a clean result or post a comment", async () => {
  const pr = { number: 1, base: { sha: "a".repeat(40) }, head: { sha: "b".repeat(40) } };
  for (const response of [new Response(null, { status: 403 }), Response.json({ files: Array(300).fill({}) })]) {
    await assert.rejects(checkPullRequest({
      pr, repo: "org/repo", token: "fake", comment: true, fetchImpl: async () => response,
    }), /comparison|300/);
  }
});

test("an installed app updates only its own review, even with older Actions comments", async () => {
  const pr = { number: 1, base: { sha: "a".repeat(40) }, head: { sha: "b".repeat(40) } };
  const writes = [];
  const fetchImpl = async (url, options) => {
    if (url.includes("/compare/")) return Response.json({ files: [{filename: file, status: "added"}], merge_base_commit: pr.base });
    if (url.includes("/contents/")) return new Response(before);
    if (url.endsWith("/pulls/1")) return Response.json(pr);
    if (url.includes("/comments?")) return Response.json(["github-actions[bot]", "0txio", "0txio[bot]"].map(
      (login, id) => ({ id: id + 1, user: { login }, body: marker })));
    assert.equal(options.method, "PATCH");
    assert.match(JSON.parse(options.body).body, /href="https:\/\/0tx\.io\/">0tx\.io<\/a>/);
    writes.push(url.split("/").pop());
    return Response.json({ id: 3 });
  };
  const input = { pr, repo: "org/repo", token: "fake", comment: true, fetchImpl, appSlug: "0txio" };
  await checkPullRequest(input);
  await assert.rejects(checkPullRequest({ ...input, appSlug: "someone[bot]" }), /app-slug/);
  assert.deepEqual(writes, ["3"]);
});
