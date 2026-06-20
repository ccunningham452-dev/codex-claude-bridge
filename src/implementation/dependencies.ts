import { readFile } from "node:fs/promises";
import path from "node:path";
import type { DependencyRequest } from "../contracts/types.js";

const MANIFEST_DEPENDENCY_SECTIONS = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"];
const LOCKFILES = ["package-lock.json", "pnpm-lock.yaml", "yarn.lock", "bun.lock", "bun.lockb"];

export async function classifyDependencyRequests(input: {
  cwd: string;
  requests: DependencyRequest[];
}): Promise<DependencyRequest[]> {
  return await Promise.all(
    input.requests.map(async (request) => ({
      ...request,
      status: (await dependencyAppearsPresent(input.cwd, request.name)) ? "already_satisfied" : "requested",
    })),
  );
}

async function dependencyAppearsPresent(cwd: string, name: string): Promise<boolean> {
  if (!name || name === "unknown") return false;
  if (await dependencyInPackageJson(cwd, name)) return true;
  return await dependencyInLockfile(cwd, name);
}

async function dependencyInPackageJson(cwd: string, name: string): Promise<boolean> {
  try {
    const parsed = JSON.parse(await readFile(path.join(cwd, "package.json"), "utf8")) as Record<string, unknown>;
    for (const sectionName of MANIFEST_DEPENDENCY_SECTIONS) {
      const section = parsed[sectionName];
      if (section && typeof section === "object" && name in section) {
        return true;
      }
    }
  } catch {
    return false;
  }
  return false;
}

async function dependencyInLockfile(cwd: string, name: string): Promise<boolean> {
  for (const file of LOCKFILES) {
    const content = await readFile(path.join(cwd, file), "utf8").catch(() => undefined);
    if (content?.includes(name)) {
      return true;
    }
  }
  return false;
}
