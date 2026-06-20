import { readFile } from "node:fs/promises";
import path from "node:path";
import type { BridgeConfig } from "./contracts/types.js";
import { validateBridgeConfig } from "./contracts/validators.js";

export const DEFAULT_CONFIG: BridgeConfig = {
  schemaVersion: "bridge.config.v1",
  artifactRoot: ".automation",
  defaultBaseBranch: "main",
  models: {
    claudeReviewer: "default",
    codexImplementer: "default",
  },
  loops: {
    spec: {
      minReviews: 2,
      maxReviews: 5,
      newFindingSeverityThresholdAfterRound1: "medium",
      allowedEditPaths: ["Planning/**", "docs/**", "specs/**", "**/*.md"],
      autoRevertOutOfScopeEdits: false,
    },
    pr: {
      maxReviews: 5,
      newFindingSeverityThresholdAfterRound1: "medium",
      maxConsecutiveVerificationFailures: 2,
    },
  },
  diff: {
    maxBytes: 307200,
    exclude: [
      "**/node_modules/**",
      "**/.next/**",
      "**/dist/**",
      "**/build/**",
      "**/coverage/**",
      "**/*.lock",
      "**/package-lock.json",
      "**/pnpm-lock.yaml",
      "**/yarn.lock",
      "**/*.png",
      "**/*.jpg",
      "**/*.jpeg",
      "**/*.gif",
      "**/*.pdf",
    ],
  },
  redaction: {
    denyReadPatterns: [
      ".env",
      ".env.*",
      "**/.env",
      "**/.env.*",
      "**/secrets/**",
      "**/*credential*",
      "**/*credentials*",
      "**/*.secret",
      "**/*.secrets",
      "**/*.token",
      "**/*auth-token*",
      "**/*.key",
      "**/*api-key*",
      "**/*private-key*",
      "**/*.pem",
      "**/*.p12",
      "**/*.mobileprovision",
    ],
  },
  verification: {
    commands: [
      { name: "lint", command: "npm run lint" },
      { name: "typecheck", command: "npm run typecheck" },
      { name: "test", command: "npm test" },
      { name: "build", command: "npm run build" },
    ],
    ciWaitSeconds: 900,
  },
  git: {
    branchPrefix: "feat/",
    autoCommitImplementation: false,
    autoPush: false,
    createDraftPr: false,
    reviewCommitMessage: "fix(review): address findings {ids} [bridge run {runId}]",
    postPrComments: false,
  },
  claude: {
    strictMcpConfig: true,
    settingSources: ["project"],
    sessionStrategy: "fresh",
    reviewTimeoutMs: 1_200_000,
    effort: "high",
  },
  codex: {
    sandbox: "workspace-write",
    sessionStrategy: "fresh",
    effort: "high",
    networkAccess: false,
    dependencyInstallPolicy: "bridge-preinstall",
    neutralizeUserConfigWhereSupported: true,
  },
};

export async function loadConfig(cwd: string): Promise<{ config: BridgeConfig; path?: string }> {
  const configPath = path.join(cwd, "bridge.config.json");
  try {
    const raw = await readFile(configPath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    return { config: validateBridgeConfig(deepMerge(DEFAULT_CONFIG, parsed)), path: configPath };
  } catch (error) {
    if (isNotFound(error)) {
      return { config: DEFAULT_CONFIG };
    }
    throw error;
  }
}

function deepMerge<T>(base: T, override: unknown, keyPath: string[] = []): T {
  if (Array.isArray(base) && Array.isArray(override) && keyPath.join(".") === "redaction.denyReadPatterns") {
    return [...new Set([...base, ...override])] as T;
  }
  if (!isPlainObject(base) || !isPlainObject(override)) {
    return (override === undefined ? base : override) as T;
  }
  const output: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(override)) {
    output[key] = key in output ? deepMerge(output[key], value, [...keyPath, key]) : value;
  }
  return output as T;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNotFound(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}
