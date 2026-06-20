import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { mapGhChecksToCiStatus } from "../dist/pr/ci.js";
import { parseGhNameStatus } from "../dist/pr/name-status.js";
import { adjudicateDispute, terminalPrStage } from "../dist/loop/pr-loop.js";

test("gh name-status parser handles renames and paths with spaces", () => {
  const files = parseGhNameStatus("M\tsrc/app.ts\nA\tdocs/spec with spaces.md\nR100\told name.ts\tnew name.ts\n");

  assert.deepEqual(files, [
    { path: "src/app.ts", status: "modified" },
    { path: "docs/spec with spaces.md", status: "added" },
    { path: "new name.ts", status: "renamed" },
  ]);
});

test("ci mapper fails closed for failed checks and reports unknown when no checks exist", () => {
  assert.equal(mapGhChecksToCiStatus({ checks: [], headSha: "abc" }).status, "unknown");
  assert.equal(
    mapGhChecksToCiStatus({
      headSha: "abc",
      checks: [
        { name: "lint", conclusion: "success" },
        { name: "test", conclusion: "failure" },
      ],
    }).status,
    "failed",
  );
  assert.equal(mapGhChecksToCiStatus({ headSha: "abc", checks: [{ name: "build", state: "in_progress" }] }).status, "pending");
  assert.equal(mapGhChecksToCiStatus({ headSha: "abc", checks: [{ name: "build", conclusion: "startup_failure" }] }).status, "failed");
});

test("pr terminal stage gates unknown ci unless explicitly allowed", () => {
  assert.equal(
    terminalPrStage({
      reviewStatus: "clear_to_merge",
      activeFindingCount: 0,
      disputedFindingCount: 0,
      ciStatus: "failed",
      allowUnknownCi: true,
    }),
    "blocked_ci_failed",
  );
  assert.equal(
    terminalPrStage({
      reviewStatus: "clear_to_merge",
      activeFindingCount: 0,
      disputedFindingCount: 0,
      ciStatus: "pending",
      allowUnknownCi: true,
    }),
    "blocked_ci_pending",
  );
  assert.equal(
    terminalPrStage({
      reviewStatus: "clear_to_merge",
      activeFindingCount: 0,
      disputedFindingCount: 0,
      ciStatus: "unknown",
      allowUnknownCi: false,
    }),
    "blocked_ci_unknown",
  );
  assert.equal(
    terminalPrStage({
      reviewStatus: "clear_to_merge",
      activeFindingCount: 0,
      disputedFindingCount: 1,
      ciStatus: "unknown",
      allowUnknownCi: true,
    }),
    "pr_clear_to_merge_with_disputes",
  );
});

test("adjudication accepted parks with ruling while dismissed removes the dispute", () => {
  const dispute = {
    id: "P4-008",
    finding: finding("P4-008"),
    reason: "Codex rejected but Claude re-raised.",
    disputedRound: 2,
  };
  const accepted = adjudicateDispute({
    disputes: [dispute],
    findingId: "P4-008",
    ruling: "accepted",
    reason: "The reviewer agrees it must be fixed.",
    decidedAt: "2026-06-12T00:00:00.000Z",
  });
  assert.equal(accepted.disputes.length, 1);
  assert.equal(accepted.disputes[0].ruling.decision, "accepted");

  const dismissed = adjudicateDispute({
    disputes: accepted.disputes,
    findingId: "P4-008",
    ruling: "dismissed",
    reason: "Fixed by commit abc123.",
    decidedAt: "2026-06-12T00:01:00.000Z",
  });
  assert.equal(dismissed.disputes.length, 0);
  assert.equal(dismissed.adjudicated.ruling.decision, "dismissed");
});

test("pr-review dry-run collects gh artifacts without calling Claude", async () => {
  const repo = await makeGitRepo();
  git(repo, ["checkout", "-b", "feat/pr"]);
  await writeFile(path.join(repo, "feature.txt"), "feature\n", "utf8");
  git(repo, ["add", "feature.txt"]);
  git(repo, ["commit", "-m", "feat: pr"]);
  await writeFile(path.join(repo, "bridge.config.json"), JSON.stringify({ verification: { commands: [{ name: "ok", command: "true" }] } }), "utf8");
  git(repo, ["add", "bridge.config.json"]);
  git(repo, ["commit", "-m", "chore: bridge config"]);
  const headSha = git(repo, ["rev-parse", "HEAD"]);
  const fakeBin = await makeFakeGh(headSha);

  const output = execFileSync(
    "node",
    [path.resolve("dist/cli.js"), "pr-review", "--cwd", repo, "--pr", "12", "--dry-run", "--allow-unknown-ci"],
    {
      cwd: process.cwd(),
      encoding: "utf8",
      env: { ...process.env, PATH: `${fakeBin}${path.delimiter}${process.env.PATH}` },
    },
  );
  const parsed = JSON.parse(output);
  const rawDiff = await readFile(path.join(parsed.runRoot, "rounds", "1", "pr", "pr-diff.raw.patch"), "utf8");
  const redactedDiff = await readFile(path.join(parsed.runRoot, "rounds", "1", "pr", "pr-diff.redacted.patch"), "utf8");
  const request = JSON.parse(await readFile(path.join(parsed.runRoot, "rounds", "1", "review-request.json"), "utf8"));
  const exclude = await readFile(path.join(repo, ".git", "info", "exclude"), "utf8");
  const artifactIgnore = JSON.parse(await readFile(path.join(parsed.runRoot, "artifact-ignore.json"), "utf8"));

  assert.equal(parsed.status, "dry_run");
  assert.match(rawDiff, /sk-123456789012345678901234/);
  assert.doesNotMatch(redactedDiff, /sk-123456789012345678901234/);
  assert.equal(request.reviewMode, "pr_review");
  assert.equal(request.ciStatus, "unknown");
  assert.deepEqual(request.changedFiles, [{ path: "feature.txt", status: "modified" }]);
  assert.match(exclude, /\.automation\//);
  assert.equal(artifactIgnore.status, "added_to_git_info_exclude");
  assert.equal(git(repo, ["status", "--porcelain"]), "");
});

test("pr-review dry-run blocks dirty local files before snapshot", async () => {
  const repo = await makeGitRepo();
  git(repo, ["checkout", "-b", "feat/dirty"]);
  await writeFile(path.join(repo, "feature.txt"), "feature\n", "utf8");
  git(repo, ["add", "feature.txt"]);
  git(repo, ["commit", "-m", "feat: dirty"]);
  const headSha = git(repo, ["rev-parse", "HEAD"]);
  await writeFile(path.join(repo, "local-only.js"), "const LEAK = 1;\n", "utf8");
  const fakeBin = await makeFakeGh(headSha, "feat/dirty");

  let output = "";
  try {
    execFileSync("node", [path.resolve("dist/cli.js"), "pr-review", "--cwd", repo, "--pr", "12", "--dry-run"], {
      cwd: process.cwd(),
      encoding: "utf8",
      env: { ...process.env, PATH: `${fakeBin}${path.delimiter}${process.env.PATH}` },
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    output = `${error.stdout ?? ""}${error.stderr ?? ""}`;
  }

  assert.match(output, /dirty_worktree/);
});

async function makeGitRepo() {
  const repo = await mkdtemp(path.join(os.tmpdir(), "bridge-phase4-git-"));
  git(repo, ["init", "-b", "main"]);
  git(repo, ["config", "user.email", "test@example.com"]);
  git(repo, ["config", "user.name", "Bridge Test"]);
  await writeFile(path.join(repo, "README.md"), "repo\n", "utf8");
  git(repo, ["add", "README.md"]);
  git(repo, ["commit", "-m", "initial"]);
  return repo;
}

async function makeFakeGh(headSha, headRefName = "feat/pr") {
  const dir = await mkdtemp(path.join(os.tmpdir(), "bridge-phase4-fake-gh-"));
  const script = path.join(dir, "gh");
  await writeFile(
    script,
    `#!/bin/sh
if [ "$1" = "pr" ] && [ "$2" = "view" ]; then
  printf '%s\\n' '{"number":12,"title":"feat: bridge pr","body":"body","state":"OPEN","isDraft":true,"url":"https://example.test/pr/12","baseRefName":"main","baseRefOid":"base-sha","headRefName":"${headRefName}","headRefOid":"${headSha}","files":[{"path":"feature.txt","changeType":"MODIFIED"}]}'
  exit 0
fi
if [ "$1" = "pr" ] && [ "$2" = "diff" ] && [ "$4" = "--patch" ]; then
  printf '%s\\n' 'diff --git a/feature.txt b/feature.txt'
  printf '%s\\n' '+token: sk-123456789012345678901234'
  exit 0
fi
if [ "$1" = "pr" ] && [ "$2" = "diff" ] && [ "$4" = "--name-status" ]; then
  printf '%s\\n' 'M	feature.txt'
  exit 0
fi
if [ "$1" = "pr" ] && [ "$2" = "checks" ]; then
  printf '%s\\n' '[]'
  exit 0
fi
echo "unexpected gh args: $@" >&2
exit 1
`,
    "utf8",
  );
  await chmod(script, 0o755);
  return dir;
}

function git(cwd, args) {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function finding(id) {
  return {
    id,
    stableKey: `stable-${id}`,
    severity: "medium",
    file: "src/app.ts",
    title: "Finding",
    evidence: "evidence",
    recommendation: "recommendation",
    requiresCodexFix: true,
    firstSeenRound: 1,
  };
}
