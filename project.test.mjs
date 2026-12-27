import { test } from "node:test";
import assert from "node:assert/strict";
import { projectHeaders } from "./lib.mjs";

test("project metadata stays on the Draft origin and omits repository names", () => {
  const e = { GITHUB_ACTIONS:"true", DRAFT_REPO_VISIBILITY:"public", GITHUB_REPOSITORY_ID:"123", GITHUB_REPOSITORY:"org/foo", GITHUB_SHA:"b".repeat(40) };
  assert.deepEqual(projectHeaders("https://0tx.io", e, 7), {"x-draft-project":"123:7:"+e.GITHUB_SHA});
  assert.deepEqual(projectHeaders("https://other.example", e, 7), {});
  assert.deepEqual(projectHeaders("https://0tx.io", {}, 7), {});
});

test("project attribution requires an explicitly public repository", () => {
  for (const visibility of ["private", "internal", "", undefined]) {
    const env = { GITHUB_ACTIONS: "true", GITHUB_REPOSITORY_ID: "123", GITHUB_SHA: "b".repeat(40), DRAFT_REPO_VISIBILITY: visibility };
    assert.deepEqual(projectHeaders("https://0tx.io", env, 7), {});
  }
});
