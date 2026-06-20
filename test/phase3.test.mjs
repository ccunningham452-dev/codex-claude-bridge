import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { ensureImplementationBranch } from "../dist/git/branch.js";
import { classifyDependencyRequests } from "../dist/implementation/dependencies.js";
import { parseImplementationFinalFile, parseImplementationFinalMessage } from "../dist/implementation/result.js";
import { discoverApprovedSpecRun, hashSpecContent } from "../dist/spec/approval.js";
import { runVerification } from "../dist/verification/run.js";

test("raw spec hash is stable for redaction-triggering content", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "bridge-phase3-hash-"));
  const spec = path.join(dir, "spec.md");
  await writeFile(spec, "Auth spec\n\ntoken: sk-test-example\npassword = hunter2\n", "utf8");

  const first = await hashSpecContent(spec);
  const second = await hashSpecContent(spec);

  assert.equal(first, second);
});

test("approved spec discovery blocks ambiguous matching runs", async () => {
  const repo = await makeGitRepo();
  await mkdir(path.join(repo, "specs"), { recursive: true });
  const specPath = path.join(repo, "specs", "feature.md");
  await writeFile(specPath, "# Spec\n", "utf8");
  await writeApprovedSpecRun(repo, "approval-a", specPath, "2026-06-12T00:00:00.000Z");
  await writeApprovedSpecRun(repo, "approval-b", specPath, "2026-06-12T00:01:00.000Z");

  const discovery = await discoverApprovedSpecRun({ cwd: repo, artifactRoot: ".automation", specPath });

  assert.equal(discovery.status, "ambiguous");
  assert.equal(discovery.candidates.length, 2);
});

test("implementation branch is created from base sha, not ambient feature head", async () => {
  const repo = await makeGitRepo();
  const baseSha = git(repo, ["rev-parse", "HEAD"]);
  git(repo, ["checkout", "-b", "other-work"]);
  await writeFile(path.join(repo, "other.txt"), "other\n", "utf8");
  git(repo, ["add", "other.txt"]);
  git(repo, ["commit", "-m", "other work"]);

  const blocked = await ensureImplementationBranch({
    cwd: repo,
    branch: "feat/example",
    baseRef: "main",
    branchPrefix: "feat/",
  });

  assert.equal(blocked.status, "blocked");
  assert.equal(blocked.reason, "non_base_head");
  assert.equal(blocked.baseSha, baseSha);
});

test("verification runner blocks empty live verification config", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "bridge-phase3-verification-empty-"));
  const result = await runVerification({ cwd: dir, commands: [], outputDir: dir });

  assert.equal(result.status, "not_run");
  assert.equal(result.commands[0].reason, "no_verification_commands_configured");
});

test("verification runner records pass and failure with timeout metadata", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "bridge-phase3-verification-"));
  const result = await runVerification({
    cwd: dir,
    outputDir: dir,
    commands: [
      { name: "ok", command: "printf ok", timeoutMs: 1000 },
      { name: "skip", command: "printf skipped", timeoutMs: 1000 },
    ],
  });

  assert.equal(result.status, "passed");
  assert.equal(result.commands[0].timeoutMs, 1000);
  const output = await readFile(path.join(dir, result.commands[0].outputPath), "utf8");
  assert.match(output, /ok/);
});

test("verification runner redacts captured command output", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "bridge-phase3-verification-redact-"));
  const result = await runVerification({
    cwd: dir,
    outputDir: dir,
    commands: [{ name: "secret", command: "printf 'token: sk-123456789012345678901234'", timeoutMs: 1000 }],
  });
  const output = await readFile(path.join(dir, result.commands[0].outputPath), "utf8");

  assert.equal(result.status, "passed");
  assert.doesNotMatch(output, /sk-123456789012345678901234/);
  assert.match(output, /\[REDACTED\]/);
});

test("invalid implementation JSON with changed files becomes partial parse failed", () => {
  const fallback = implementationFallback({ changedFiles: ["src/app.ts"] });
  const result = parseImplementationFinalMessage({
    raw: "not-json",
    fallback,
    changedFiles: ["src/app.ts"],
  });

  assert.equal(result.status, "partial");
  assert.equal(result.parseFailed, true);
});

test("missing implementation final message is audited as parse failed", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "bridge-phase3-missing-final-"));
  const fallback = implementationFallback({ changedFiles: ["src/app.ts"], finalMessagePath: path.join(dir, "missing.md") });
  const result = await parseImplementationFinalFile({
    finalMessagePath: fallback.finalMessagePath,
    fallback,
    changedFiles: ["src/app.ts"],
  });

  assert.equal(result.status, "partial");
  assert.equal(result.parseFailed, true);
  assert.equal(result.blockedReason, undefined);
});

test("model-supplied implementation git fields are overwritten by fallback", () => {
  const fallback = implementationFallback({ changedFiles: ["src/app.ts"], baseSha: "real-base" });
  const result = parseImplementationFinalMessage({
    raw: JSON.stringify({
      schemaVersion: "bridge.implementation_result.v1",
      status: "implemented",
      baseSha: "fake-base",
      changedFiles: ["fake.ts"],
      dependencyRequests: [{ name: "left-pad", reason: "demo", status: "requested" }],
      summary: "done",
    }),
    fallback,
    changedFiles: ["src/app.ts"],
  });

  assert.equal(result.baseSha, "real-base");
  assert.deepEqual(result.changedFiles, ["src/app.ts"]);
  assert.equal(result.dependencyRequests[0].name, "left-pad");
});

test("dependency classification is bridge-verified, not model-trusted", async () => {
  const repo = await mkdtemp(path.join(os.tmpdir(), "bridge-phase3-deps-"));
  await writeFile(path.join(repo, "package.json"), JSON.stringify({ dependencies: { react: "19.0.0" } }), "utf8");

  const result = await classifyDependencyRequests({
    cwd: repo,
    requests: [
      { name: "react", reason: "present", status: "requested" },
      { name: "left-pad", reason: "missing but model claimed present", status: "already_satisfied" },
    ],
  });

  assert.equal(result.find((request) => request.name === "react")?.status, "already_satisfied");
  assert.equal(result.find((request) => request.name === "left-pad")?.status, "requested");
});

test("draft-pr dry run honours an explicit body file", async () => {
  const repo = await makeGitRepo();
  await writeFile(path.join(repo, ".gitignore"), ".automation/\n", "utf8");
  git(repo, ["add", ".gitignore"]);
  git(repo, ["commit", "-m", "ignore automation"]);
  git(repo, ["checkout", "-b", "feat/body"]);
  await writeFile(path.join(repo, "feature.txt"), "feature\n", "utf8");
  git(repo, ["add", "feature.txt"]);
  git(repo, ["commit", "-m", "feat: body"]);
  await writeFile(path.join(repo, "bridge.config.json"), JSON.stringify({ verification: { commands: [{ name: "ok", command: "true" }] } }), "utf8");
  await writeFile(path.join(repo, "body.md"), "Custom PR body\n", "utf8");
  git(repo, ["add", "bridge.config.json", "body.md"]);
  git(repo, ["commit", "-m", "chore: pr fixture"]);

  const output = execFileSync("node", [
    path.resolve("dist/cli.js"),
    "draft-pr",
    "--cwd",
    repo,
    "--base",
    "main",
    "--title",
    "feat: body",
    "--body",
    "body.md",
    "--dry-run",
  ], { cwd: process.cwd(), encoding: "utf8" });
  const parsed = JSON.parse(output);
  const body = await readFile(path.join(parsed.runRoot, "draft-pr", "pr-body.md"), "utf8");

  assert.equal(parsed.status, "prepared");
  assert.equal(body, "Custom PR body\n");
});

test("draft-pr auto-commit creates an audited local commit when configured", async () => {
  const repo = await makeGitRepo();
  await writeFile(path.join(repo, ".gitignore"), ".automation/\n", "utf8");
  git(repo, ["add", ".gitignore"]);
  git(repo, ["commit", "-m", "ignore automation"]);
  git(repo, ["checkout", "-b", "feat/autocommit"]);
  await writeFile(
    path.join(repo, "bridge.config.json"),
    JSON.stringify({
      verification: { commands: [{ name: "ok", command: "true" }] },
      git: { autoCommitImplementation: true, autoPush: false, createDraftPr: false },
    }),
    "utf8",
  );
  await writeFile(path.join(repo, "feature.txt"), "feature\n", "utf8");

  const output = execFileSync("node", [
    path.resolve("dist/cli.js"),
    "draft-pr",
    "--cwd",
    repo,
    "--base",
    "main",
    "--title",
    "feat: autocommit",
  ], { cwd: process.cwd(), encoding: "utf8" });
  const parsed = JSON.parse(output);
  const result = JSON.parse(await readFile(path.join(parsed.runRoot, "draft-pr", "draft-pr-result.json"), "utf8"));

  assert.equal(parsed.status, "committed");
  assert.equal(result.status, "committed");
  assert.match(result.commitSha, /^[0-9a-f]{40}$/);
  assert.equal(git(repo, ["status", "--porcelain"]), "");
});

test("draft-pr auto-commit blocks denied dirty files when called standalone", async () => {
  const repo = await makeGitRepo();
  await writeFile(path.join(repo, ".gitignore"), ".automation/\n", "utf8");
  git(repo, ["add", ".gitignore"]);
  git(repo, ["commit", "-m", "ignore automation"]);
  git(repo, ["checkout", "-b", "feat/autocommit-secret"]);
  await writeFile(
    path.join(repo, "bridge.config.json"),
    JSON.stringify({
      verification: { commands: [{ name: "ok", command: "true" }] },
      git: { autoCommitImplementation: true, autoPush: false, createDraftPr: false },
    }),
    "utf8",
  );
  await writeFile(path.join(repo, ".env"), "TOKEN=secret\n", "utf8");
  await writeFile(path.join(repo, "feature.txt"), "feature\n", "utf8");

  let error;
  try {
    execFileSync("node", [
      path.resolve("dist/cli.js"),
      "draft-pr",
      "--cwd",
      repo,
      "--base",
      "main",
      "--title",
      "feat: autocommit secret",
    ], { cwd: process.cwd(), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  } catch (caught) {
    error = caught;
  }

  assert.equal(error?.status, 3);
  const parsed = JSON.parse(error.stderr);
  assert.equal(parsed.reason, "unsafe_changed_files");
  const unsafe = JSON.parse(await readFile(path.join(parsed.runRoot, "draft-pr", "unsafe-changed-files.json"), "utf8"));
  assert.deepEqual(unsafe, [".env"]);
  assert.match(git(repo, ["status", "--porcelain"]), /\.env/);
});

test("draft-pr body discloses implementation overrides, changed files, and dependencies", async () => {
  const repo = await makeGitRepo();
  await writeFile(path.join(repo, ".gitignore"), ".automation/\n", "utf8");
  git(repo, ["add", ".gitignore"]);
  git(repo, ["commit", "-m", "ignore automation"]);
  git(repo, ["checkout", "-b", "feat/disclosures"]);
  await writeFile(path.join(repo, "feature.txt"), "feature\n", "utf8");
  git(repo, ["add", "feature.txt"]);
  git(repo, ["commit", "-m", "feat: disclosures"]);

  const runRoot = path.join(repo, ".automation", "runs", "implementation-run");
  await mkdir(path.join(runRoot, "implementation"), { recursive: true });
  await writeFile(
    path.join(runRoot, "implementation", "implementation-result.json"),
    JSON.stringify(
      implementationFallback({
        status: "implemented",
        specPath: path.join(repo, "specs", "feature.md"),
        changedFiles: ["feature.txt"],
        acceptedDisputes: true,
        allowedUnreviewedSpec: true,
        acceptedSpecDrift: true,
        dependencyRequests: [{ name: "react", reason: "already in manifest", status: "already_satisfied" }],
        summary: "Implemented disclosure feature.",
      }),
      null,
      2,
    ),
    "utf8",
  );
  await writeFile(path.join(runRoot, "implementation", "verification-result.json"), JSON.stringify({ status: "passed" }), "utf8");

  const output = execFileSync("node", [
    path.resolve("dist/cli.js"),
    "draft-pr",
    "--cwd",
    repo,
    "--base",
    "main",
    "--title",
    "feat: disclosures",
    "--run",
    ".automation/runs/implementation-run",
    "--dry-run",
  ], { cwd: process.cwd(), encoding: "utf8" });
  const parsed = JSON.parse(output);
  const body = await readFile(path.join(parsed.runRoot, "draft-pr", "pr-body.md"), "utf8");

  assert.match(body, /feature\.txt/);
  assert.match(body, /react: already_satisfied/);
  assert.match(body, /Accept disputes: yes/);
  assert.match(body, /Allow unreviewed spec: yes/);
  assert.match(body, /Accept spec drift: yes/);
  assert.match(body, /Allow failing verification: no/);
});

async function makeGitRepo() {
  const repo = await mkdtemp(path.join(os.tmpdir(), "bridge-phase3-git-"));
  git(repo, ["init", "-b", "main"]);
  git(repo, ["config", "user.email", "test@example.com"]);
  git(repo, ["config", "user.name", "Bridge Test"]);
  await writeFile(path.join(repo, "README.md"), "repo\n", "utf8");
  git(repo, ["add", "README.md"]);
  git(repo, ["commit", "-m", "initial"]);
  return repo;
}

async function writeApprovedSpecRun(repo, runId, specPath, createdAt) {
  const runRoot = path.join(repo, ".automation", "runs", runId);
  await mkdir(runRoot, { recursive: true });
  await writeFile(
    path.join(runRoot, "metadata.json"),
    JSON.stringify(
      {
        schemaVersion: "bridge.metadata.v1",
        command: "spec-loop",
        createdAt,
        specPath,
        approvedArtifact: {
          path: specPath,
          sha256: await hashSpecContent(specPath),
          hashSource: "raw_file",
          capturedFromRound: 2,
          capturedAt: createdAt,
        },
      },
      null,
      2,
    ),
    "utf8",
  );
  await writeFile(
    path.join(runRoot, "loop-state.json"),
    JSON.stringify(
      {
        schemaVersion: "bridge.loop_state.v1",
        runId,
        stage: "spec_clear",
        reviewRound: 2,
        maxReviewRounds: 5,
        disputedFindingIds: [],
      },
      null,
      2,
    ),
    "utf8",
  );
}

function git(cwd, args) {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function implementationFallback(overrides = {}) {
  return {
    schemaVersion: "bridge.implementation_result.v1",
    status: "implemented",
    runId: "run",
    specPath: "spec.md",
    acceptedDisputes: false,
    allowedUnreviewedSpec: false,
    acceptedSpecDrift: false,
    branch: "feat/example",
    baseRef: "main",
    baseSha: "base",
    startSha: "base",
    gitHeadBefore: "base",
    gitHeadAfter: "base",
    currentSpecSha256: "spec",
    changedFiles: [],
    dependencyRequests: [],
    finalMessagePath: "final.md",
    summary: "fallback",
    ...overrides,
  };
}
