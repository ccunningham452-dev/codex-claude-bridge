export function parseClaudeJsonOutput(stdout: string): unknown {
  const parsed = parseJsonMaybeFenced(stdout);
  if (typeof parsed === "object" && parsed !== null && "result" in parsed) {
    const result = (parsed as { result: unknown }).result;
    if (typeof result === "string") {
      return parseJsonMaybeFenced(result);
    }
    return result;
  }
  return parsed;
}

function parseJsonMaybeFenced(value: string): unknown {
  const stripped = stripJsonFence(value);
  try {
    return JSON.parse(stripped) as unknown;
  } catch (error) {
    const embedded = extractFirstJsonObject(stripped);
    if (embedded) {
      return JSON.parse(embedded) as unknown;
    }
    throw error;
  }
}

function stripJsonFence(value: string): string {
  const trimmed = value.trim();
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return fenced ? fenced[1].trim() : trimmed;
}

function extractFirstJsonObject(value: string): string | undefined {
  const start = value.indexOf("{");
  if (start === -1) return undefined;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < value.length; index += 1) {
    const char = value[index];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (char === "\\") {
        escaped = true;
      } else if (char === "\"") {
        inString = false;
      }
      continue;
    }
    if (char === "\"") {
      inString = true;
      continue;
    }
    if (char === "{") {
      depth += 1;
      continue;
    }
    if (char === "}") {
      depth -= 1;
      if (depth === 0) {
        return value.slice(start, index + 1);
      }
    }
  }
  return undefined;
}
