import type { CiStatus } from "../contracts/types.js";

type GhCheck = {
  name?: unknown;
  state?: unknown;
  conclusion?: unknown;
  bucket?: unknown;
  startedAt?: unknown;
  completedAt?: unknown;
  link?: unknown;
};

const FAILED = new Set(["failure", "failed", "cancelled", "canceled", "timed_out", "timedout", "action_required", "startup_failure"]);
const PENDING = new Set(["queued", "pending", "in_progress", "waiting", "requested"]);
const PASSED = new Set(["success", "successful", "skipped", "neutral", "pass", "passed"]);

export function mapGhChecksToCiStatus(input: { checks: unknown; headSha: string; collectedAt?: string }): CiStatus {
  const checks = Array.isArray(input.checks) ? input.checks.map(normaliseCheck) : [];
  const status = aggregateStatus(checks);
  return {
    schemaVersion: "bridge.ci_status.v1",
    status,
    source: "gh_pr_checks",
    collectedAt: input.collectedAt ?? new Date().toISOString(),
    headSha: input.headSha,
    checks,
  };
}

export function markCiStale(ci: CiStatus, currentHeadSha: string): CiStatus {
  if (ci.headSha === currentHeadSha) return ci;
  return {
    ...ci,
    stale: true,
    staleReason: `CI was collected for ${ci.headSha}, current PR head is ${currentHeadSha}`,
  };
}

function aggregateStatus(checks: CiStatus["checks"]): CiStatus["status"] {
  if (checks.length === 0) return "unknown";
  let sawPending = false;
  for (const check of checks) {
    const values = [check.conclusion, check.state, check.bucket].map((value) => normalise(value));
    if (values.some((value) => FAILED.has(value))) return "failed";
    if (values.some((value) => PENDING.has(value))) sawPending = true;
  }
  if (sawPending) return "pending";
  return checks.every((check) => [check.conclusion, check.state, check.bucket].some((value) => PASSED.has(normalise(value)))) ? "passed" : "unknown";
}

function normaliseCheck(value: GhCheck): CiStatus["checks"][number] {
  return {
    name: typeof value.name === "string" ? value.name : "unknown",
    state: stringish(value.state),
    conclusion: stringish(value.conclusion),
    bucket: stringish(value.bucket),
    startedAt: stringish(value.startedAt),
    completedAt: stringish(value.completedAt),
    link: stringish(value.link),
  };
}

function stringish(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function normalise(value: unknown): string {
  return typeof value === "string" ? value.toLowerCase() : "";
}
