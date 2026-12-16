import assert from "node:assert/strict";
import { test } from "node:test";
import { branchOfMerge, commitType, renderChangelog } from "../changelog.mjs";

test("reads the branch of a --no-ff merge subject", () => {
  assert.equal(branchOfMerge("Merge branch 'feat/cited-reply-drafts'"), "feat/cited-reply-drafts");
  assert.equal(branchOfMerge("Merge branch 'fix/x' into main"), "fix/x");
  assert.equal(branchOfMerge("Merge pull request #3 from a/b"), null);
  assert.equal(branchOfMerge("feat: Merge branch 'x'"), null);
});

test("classifies Conventional Commit types", () => {
  assert.equal(commitType("feat(api): add x"), "feat");
  assert.equal(commitType("fix!: break y"), "fix");
  assert.equal(commitType("Fix: capitalised"), "other");
  assert.equal(commitType("wip(api): unknown type"), "other");
});

test("renders releases newest first with commits grouped by type", () => {
  const text = renderChangelog([
    {
      version: "1.0.0-rc.1",
      date: null,
      merges: [{ branch: "fix/security-hardening", date: "2026-12-16", sha: "abc1234", commits: ["test(security): b", "fix(security): a", "chore: c"] }],
    },
    { version: "0.9.0", date: "2026-12-01", merges: [] },
  ]);
  assert.match(text, /^# Changelog\n/);
  assert.ok(text.indexOf("## 1.0.0-rc.1 — unreleased") < text.indexOf("## 0.9.0 — 2026-12-01"));
  assert.match(text, /### `fix\/security-hardening` \(merged 2026-12-16, abc1234\)\n\n- fix\(security\): a\n- test\(security\): b\n- chore: c\n/);
  assert.match(text, /## 0\.9\.0 — 2026-12-01\n\nNo merged branches\./);
  assert.ok(text.endsWith("\n"));
});

test("escapes markup in commit subjects", () => {
  const text = renderChangelog([{ version: "1", date: null, merges: [{ branch: "b", date: "d", sha: "s", commits: ["fix: drop <script> and [link](x) `code`"] }] }]);
  assert.match(text, /- fix: drop \\<script\\> and \\\[link\\\]\(x\) \\`code\\`/);
});
