import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { DEFAULT_CONFIG } from "../dist/config.js";
import { redactText } from "../dist/security/redact.js";
import { createSanitisedSnapshot } from "../dist/security/snapshot.js";

test("redacts common secret assignments", () => {
  const redacted = redactText(
    "API_KEY=sk-supersecret123456789012345\npassword: hunter2-secret\njwt=eyJaaaaaaaaaa.bbbbbbbbbbbb.cccccccc",
  );
  assert.match(redacted, /\[REDACTED\]/);
  assert.equal(redacted.includes("hunter2-secret"), false);
  assert.equal(redacted.includes("eyJaaaaaaaaaa"), false);
});

test("redaction preserves benign code-like dotted values and type annotations", () => {
  const benign = [
    'const artifactFlag = args.flags.get("artifact");',
    'schemaVersion: "bridge.metadata.v1",',
    "const endpoint = 'https://api.example.com/v1';",
    "const version = pkg.version.string;",
    "type TokenShape = { token: string; password: boolean };",
  ].join("\n");

  assert.equal(redactText(benign), benign);
});

test("sanitised snapshot excludes env and repo claude settings, then writes bridge settings", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "bridge-snapshot-"));
  const sourceRoot = path.join(root, "repo");
  const runRoot = path.join(root, "run");

  await mkdir(path.join(sourceRoot, ".claude"), { recursive: true });
  await mkdir(path.join(sourceRoot, "src"), { recursive: true });
  await writeFile(path.join(sourceRoot, ".env"), "TOKEN=should-not-copy\n", "utf8");
  await writeFile(path.join(sourceRoot, ".claude", "settings.json"), '{"hooks":{"bad":true}}\n', "utf8");
  await writeFile(path.join(sourceRoot, "src", "app.ts"), "const API_KEY='super-secret-value'\n", "utf8");

  const snapshot = await createSanitisedSnapshot({ sourceRoot, runRoot, config: DEFAULT_CONFIG });
  const app = await readFile(path.join(snapshot.snapshotRoot, "src", "app.ts"), "utf8");
  const bridgeSettings = await readFile(path.join(snapshot.snapshotRoot, ".claude", "settings.json"), "utf8");

  await assert.rejects(access(path.join(snapshot.snapshotRoot, ".env")));
  assert.equal(app.includes("super-secret-value"), false);
  assert.deepEqual(JSON.parse(bridgeSettings), {});

  await rm(root, { recursive: true, force: true });
});

test("sanitised snapshot keeps common source filenames that contain key token or secret substrings", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "bridge-snapshot-common-names-"));
  const sourceRoot = path.join(root, "repo");
  const runRoot = path.join(root, "run");

  await mkdir(path.join(sourceRoot, "src", "auth"), { recursive: true });
  await mkdir(path.join(sourceRoot, "ui"), { recursive: true });
  await writeFile(path.join(sourceRoot, "src", "auth", "tokenizer.ts"), "export const ok = true;\n", "utf8");
  await writeFile(path.join(sourceRoot, "ui", "hotkey-handler.ts"), "export const ok = true;\n", "utf8");
  await writeFile(path.join(sourceRoot, "src", "secretary.ts"), "export const ok = true;\n", "utf8");
  await writeFile(path.join(sourceRoot, "src", "monkey.ts"), "export const ok = true;\n", "utf8");
  await writeFile(path.join(sourceRoot, "api.token"), "secret token\n", "utf8");

  const snapshot = await createSanitisedSnapshot({ sourceRoot, runRoot, config: DEFAULT_CONFIG });

  await access(path.join(snapshot.snapshotRoot, "src", "auth", "tokenizer.ts"));
  await access(path.join(snapshot.snapshotRoot, "ui", "hotkey-handler.ts"));
  await access(path.join(snapshot.snapshotRoot, "src", "secretary.ts"));
  await access(path.join(snapshot.snapshotRoot, "src", "monkey.ts"));
  await assert.rejects(access(path.join(snapshot.snapshotRoot, "api.token")));
  assert.deepEqual(snapshot.skippedFiles.find((file) => file.path === "api.token"), {
    path: "api.token",
    reason: "excluded",
  });

  await rm(root, { recursive: true, force: true });
});

test("sanitised snapshot skips symlinks", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "bridge-snapshot-symlink-"));
  const sourceRoot = path.join(root, "repo");
  const runRoot = path.join(root, "run");
  const outside = path.join(root, "outside-secret.txt");

  await mkdir(path.join(sourceRoot, "src"), { recursive: true });
  await writeFile(outside, "API_KEY=sk-outsideoutsideoutsideoutside\n", "utf8");
  await symlink(outside, path.join(sourceRoot, "src", "linked.txt"));

  const snapshot = await createSanitisedSnapshot({ sourceRoot, runRoot, config: DEFAULT_CONFIG });

  await assert.rejects(access(path.join(snapshot.snapshotRoot, "src", "linked.txt")));
  assert.deepEqual(snapshot.skippedFiles.find((file) => file.path === "src/linked.txt"), {
    path: "src/linked.txt",
    reason: "symlink",
  });

  await rm(root, { recursive: true, force: true });
});

test("sanitised snapshot copies external artifacts into the snapshot", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "bridge-snapshot-artifact-"));
  const sourceRoot = path.join(root, "repo");
  const runRoot = path.join(root, "run");
  const artifactPath = path.join(root, "review.md");

  await mkdir(sourceRoot, { recursive: true });
  await writeFile(path.join(sourceRoot, "index.ts"), "console.log('ok')\n", "utf8");
  await writeFile(artifactPath, "Spec token=external-secret\n", "utf8");

  const snapshot = await createSanitisedSnapshot({ sourceRoot, runRoot, artifactPath, config: DEFAULT_CONFIG });
  const copiedArtifact = await readFile(snapshot.artifactPath, "utf8");
  const manifest = JSON.parse(await readFile(path.join(runRoot, "sanitised-snapshot-manifest.json"), "utf8"));

  assert.equal(snapshot.artifactPath, path.join(snapshot.snapshotRoot, "bridge-artifact.md"));
  assert.equal(copiedArtifact.includes("external-secret"), false);
  assert.equal(manifest.copiedFiles.includes("bridge-artifact.md"), true);
  assert.deepEqual(manifest.explicitArtifacts, [{ path: "bridge-artifact.md", reason: "external-artifact" }]);
  assert.equal(typeof manifest.summary.copiedBytes, "number");

  await rm(root, { recursive: true, force: true });
});

test("review dry run prompt discloses snapshot exclusions", async () => {
  const repo = await mkdtemp(path.join(tmpdir(), "bridge-review-exclusions-"));
  execFileSync("git", ["init", "-b", "main"], { cwd: repo });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo });
  execFileSync("git", ["config", "user.name", "Bridge Test"], { cwd: repo });
  await writeFile(path.join(repo, "README.md"), "# Repo\n", "utf8");
  await writeFile(path.join(repo, "package-lock.json"), "{}\n", "utf8");
  await writeFile(path.join(repo, ".env"), "TOKEN=secret\n", "utf8");
  execFileSync("git", ["add", "README.md", "package-lock.json"], { cwd: repo });
  execFileSync("git", ["commit", "-m", "initial"], { cwd: repo });

  const output = execFileSync("node", [
    path.resolve("dist/cli.js"),
    "review",
    "--cwd",
    repo,
    "--artifact",
    "README.md",
    "--task",
    "dry run",
    "--dry-run",
  ], { cwd: process.cwd(), encoding: "utf8" });
  const parsed = JSON.parse(output);
  const prompt = await readFile(path.join(parsed.runRoot, "rounds", "1", "claude-prompt.md"), "utf8");
  const request = JSON.parse(await readFile(path.join(parsed.runRoot, "rounds", "1", "review-request.json"), "utf8"));
  const snapshotRoot = path.join(parsed.runRoot, "sanitised-snapshot");

  assert.equal(request.repoPath, repo);
  assert.equal(request.snapshotRoot, snapshotRoot);
  assert.match(prompt, /Repository context:/);
  assert.match(prompt, new RegExp(`Original repo path: ${escapeRegex(repo)}`));
  assert.match(prompt, new RegExp(`Claude working directory and review snapshot: ${escapeRegex(snapshotRoot)}`));
  assert.match(prompt, /Treat the snapshot as the source of truth for file reads/);
  assert.match(prompt, /Snapshot exclusions:/);
  assert.match(prompt, /excluded: \.env/);
  assert.match(prompt, /excluded: package-lock\.json/);

  await rm(repo, { recursive: true, force: true });
});

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

test("explicit denied artifacts are copied with an override note and redacted", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "bridge-snapshot-denied-artifact-"));
  const sourceRoot = path.join(root, "repo");
  const runRoot = path.join(root, "run");
  const artifactPath = path.join(sourceRoot, ".env");

  await mkdir(sourceRoot, { recursive: true });
  await writeFile(artifactPath, "TOKEN=explicit-secret-123\n", "utf8");

  const snapshot = await createSanitisedSnapshot({ sourceRoot, runRoot, artifactPath, config: DEFAULT_CONFIG });
  const copiedArtifact = await readFile(path.join(snapshot.snapshotRoot, ".env"), "utf8");
  const manifest = JSON.parse(await readFile(path.join(runRoot, "sanitised-snapshot-manifest.json"), "utf8"));

  assert.equal(copiedArtifact.includes("explicit-secret-123"), false);
  assert.deepEqual(manifest.explicitArtifacts, [{ path: ".env", reason: "explicit-artifact-override" }]);

  await rm(root, { recursive: true, force: true });
});

test("snapshotting bridge source keeps non-fixture files redaction-clean", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "bridge-self-snapshot-"));
  const snapshot = await createSanitisedSnapshot({ sourceRoot: process.cwd(), runRoot: path.join(root, "run"), config: DEFAULT_CONFIG });
  const allowedFixtureFiles = new Set(["src/security/redact.ts"]);

  for (const file of snapshot.copiedFiles) {
    if (file.startsWith("test/") || allowedFixtureFiles.has(file)) {
      continue;
    }
    const content = await readFile(path.join(snapshot.snapshotRoot, file), "utf8");
    assert.equal(content.includes("[REDACTED]"), false, `${file} should not be redacted`);
  }

  await rm(root, { recursive: true, force: true });
});
