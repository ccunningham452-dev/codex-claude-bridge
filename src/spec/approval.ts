import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

export type SpecApproval = {
  runRoot: string;
  stage: "spec_clear" | "spec_clear_with_disputes";
  approvedSpecSha256?: string;
  approvedSpecHashSource?: string;
};

export type SpecRunDiscovery =
  | { status: "none" }
  | { status: "single"; runRoot: string }
  | { status: "ambiguous"; candidates: string[] };

export async function hashSpecContent(filePath: string): Promise<string> {
  return createHash("sha256").update(await readFile(filePath)).digest("hex");
}

export async function discoverApprovedSpecRun(input: {
  cwd: string;
  artifactRoot: string;
  specPath: string;
}): Promise<SpecRunDiscovery> {
  const runsRoot = path.resolve(input.cwd, input.artifactRoot, "runs");
  const entries = await readdir(runsRoot, { withFileTypes: true }).catch(() => []);
  const candidates: Array<{ runRoot: string; createdAt: string }> = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const runRoot = path.join(runsRoot, entry.name);
    const metadata = await readJson(path.join(runRoot, "metadata.json"));
    const loopState = await readJson(path.join(runRoot, "loop-state.json"));
    if (!metadata || !loopState) continue;
    if (metadata.command !== "spec-loop") continue;
    if (path.resolve(String(metadata.specPath)) !== path.resolve(input.specPath)) continue;
    if (loopState.stage !== "spec_clear" && loopState.stage !== "spec_clear_with_disputes") continue;
    candidates.push({ runRoot, createdAt: String(metadata.createdAt ?? entry.name) });
  }
  candidates.sort((left, right) => right.createdAt.localeCompare(left.createdAt));
  if (candidates.length === 0) return { status: "none" };
  if (candidates.length === 1) return { status: "single", runRoot: candidates[0].runRoot };
  return { status: "ambiguous", candidates: candidates.map((candidate) => candidate.runRoot) };
}

export async function loadSpecApproval(runRoot: string): Promise<SpecApproval> {
  const metadata = await readJson(path.join(runRoot, "metadata.json"));
  const loopState = await readJson(path.join(runRoot, "loop-state.json"));
  if (!metadata || !loopState) {
    throw new Error("spec run is missing metadata.json or loop-state.json");
  }
  if (loopState.stage !== "spec_clear" && loopState.stage !== "spec_clear_with_disputes") {
    throw new Error(`spec run is not approved: ${String(loopState.stage)}`);
  }
  const approved = metadata.approvedArtifact as Record<string, unknown> | undefined;
  return {
    runRoot,
    stage: loopState.stage,
    approvedSpecSha256: typeof approved?.sha256 === "string" ? approved.sha256 : undefined,
    approvedSpecHashSource: typeof approved?.hashSource === "string" ? approved.hashSource : undefined,
  };
}

async function readJson(filePath: string): Promise<Record<string, unknown> | undefined> {
  try {
    return JSON.parse(await readFile(filePath, "utf8")) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}
