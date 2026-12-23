import assert from "node:assert/strict";
import { appendFileSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { isTest, report, review } from "./check.mjs";
import { upsertPrComment } from "./lib.mjs";

export const marker = "<!-- 0tx-draft-test-check -->";

// Read source as data at immutable revisions. Never check out, import or run fork code.
export async function checkPullRequest({
  pr, repo, token, comment, appSlug = "github-actions", api = "https://api.github.com", server = "https://github.com", fetchImpl = fetch,
}) {
  assert(/^[a-z0-9][a-z0-9-]*$/.test(appSlug), "Invalid app-slug. Use the GitHub App slug without [bot].");
  assert(token && pr?.number && /^[\w.-]+\/[\w.-]+$/.test(repo), "Draft check needs a PR event and GitHub token");
  const head = pr.head.sha;
  const base = pr.base.sha;
  const sha = value => /^[a-f0-9]{40}$/.test(value);
  assert(sha(head) && sha(base), "Invalid PR revisions");
  async function get(path, raw = false) {
    const res = await fetchImpl(`${api}/repos/${repo}/${path}`, {
      headers: { authorization: `Bearer ${token}`, accept: raw ? "application/vnd.github.raw+json" : "application/vnd.github+json" },
      redirect: "error",
    });
    assert(res.ok, `Draft comparison incomplete. GitHub returned HTTP ${res.status}.`);
    if (!raw) return res.json();
    const text = await res.text();
    assert(Buffer.byteLength(text) <= 512 * 1024, "Oversized test file. Run the local check.");
    return text;
  }

  const diff = await get(`compare/${base}...${head}?per_page=1`);
  assert(diff.files.length < 300, "GitHub limits comparisons to 300 files. Run the local check.");
  assert(sha(diff.merge_base_commit.sha), "Missing merge base");
  const files = diff.files.filter(f => f.status !== "removed" && isTest(f.filename));
  assert(files.length <= 50, "More than 50 changed test files. Run the local check.");
  const rows = [];
  for (const { filename, status } of files) {
    const read = ref => get(`contents/${filename}?ref=${ref}`, true);
    const [before, after] = await Promise.all([
      status === "modified" ? read(diff.merge_base_commit.sha) : "", read(head),
    ]);
    rows.push(...review(filename, before, after));
  }
  const summary = report(rows, `${server}/${repo}/blob/${head}`);
  if (comment && (await get("pulls/" + pr.number)).head.sha === head) {
    const saved = await upsertPrComment({
      githubApiUrl: api, repo, token, prNumber: pr.number, marker, author: appSlug + "[bot]",
      createIfMissing: rows.length > 0, body: `${marker}\n${summary}`, fetchImpl,
    });
    if (!saved.ok) console.log("::warning::Draft could not update the test comment. Check pull-requests write access.");
  }
  return summary;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const env = process.env;
  const summary = await checkPullRequest({
    pr: JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8")).pull_request,
    repo: env.GITHUB_REPOSITORY, token: env.GH_TOKEN, comment: env.COMMENT === "true",
    api: env.GITHUB_API_URL, server: env.GITHUB_SERVER_URL, appSlug: env.DRAFT_APP_SLUG,
  });
  console.log(summary);
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, summary + "\n");
}
