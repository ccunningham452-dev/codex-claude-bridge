import path from "node:path";
import { runCommand } from "../process.js";
import { writeJson, writeText } from "../reports/artifacts.js";
import { redactText } from "../security/redact.js";
import type { BridgeConfig, VerificationResult } from "../contracts/types.js";

export async function runVerification(input: {
  cwd: string;
  commands: BridgeConfig["verification"]["commands"];
  outputDir: string;
  dryRun?: boolean;
}): Promise<VerificationResult> {
  const startedAt = new Date().toISOString();
  const records: VerificationResult["commands"] = [];

  if (input.dryRun) {
    for (const command of input.commands) {
      records.push({
        name: command.name,
        command: command.command,
        status: "not_run",
        timeoutMs: command.timeoutMs ?? 300_000,
        reason: "dry_run",
      });
    }
    const result = finish("not_run", startedAt, records);
    await writeJson(path.join(input.outputDir, "verification-result.json"), result);
    return result;
  }

  if (input.commands.length === 0) {
    const result = finish("not_run", startedAt, [
      {
        name: "verification",
        command: "",
        status: "not_run",
        reason: "no_verification_commands_configured",
      },
    ]);
    await writeJson(path.join(input.outputDir, "verification-result.json"), result);
    return result;
  }

  let failed = false;
  for (const command of input.commands) {
    const timeoutMs = command.timeoutMs ?? 300_000;
    if (failed) {
      records.push({
        name: command.name,
        command: command.command,
        status: "not_run",
        timeoutMs,
        reason: "previous_command_failed",
      });
      continue;
    }

    const started = Date.now();
    const result = await runCommand("/bin/sh", ["-c", command.command], { cwd: input.cwd, timeoutMs });
    const durationMs = Date.now() - started;
    const outputPath = path.join("verification", `${safeName(command.name)}.txt`);
    await writeText(path.join(input.outputDir, outputPath), redactText(renderCommandOutput(result.stdout, result.stderr, result.timedOut)));
    const status = result.exitCode === 0 && !result.timedOut ? "passed" : "failed";
    if (status === "failed") {
      failed = true;
    }
    records.push({
      name: command.name,
      command: command.command,
      status,
      exitCode: result.exitCode ?? undefined,
      outputPath,
      durationMs,
      timeoutMs,
      reason: result.timedOut ? "timeout" : undefined,
    });
  }

  const aggregateStatus = records.some((record) => record.status === "failed") ? "failed" : "passed";
  const verification = finish(aggregateStatus, startedAt, records);
  await writeJson(path.join(input.outputDir, "verification-result.json"), verification);
  return verification;
}

export function renderVerificationSummary(result: VerificationResult): string {
  return result.commands.map((command) => `- ${command.name}: ${command.status}`).join("\n") || "- none";
}

function finish(status: VerificationResult["status"], startedAt: string, commands: VerificationResult["commands"]): VerificationResult {
  return {
    schemaVersion: "bridge.verification_result.v1",
    status,
    startedAt,
    finishedAt: new Date().toISOString(),
    commands,
  };
}

function renderCommandOutput(stdout: string, stderr: string, timedOut: boolean): string {
  return `${timedOut ? "[bridge: command timed out]\n\n" : ""}# stdout\n\n${stdout}\n\n# stderr\n\n${stderr}`;
}

function safeName(name: string): string {
  return name.replace(/[^A-Za-z0-9_.-]+/g, "-").replace(/^-|-$/g, "") || "command";
}
