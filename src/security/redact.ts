const REDACTED = "[REDACTED]";
const CREDENTIALISH_VALUES = /^(?=.{8,}$)(?=.*[0-9!#$%&*+/=@^_`|~.-])[A-Za-z0-9!#$%&*+/=@^_`|~.-]+$/;
const SAFE_PLACEHOLDERS = new Set(["string", "number", "boolean", "true", "false", "null", "undefined"]);

export function redactText(input: string): string {
  return input
    .replace(
      /\b(api[_-]?key|secret|token|password|service[_-]?role|private[_-]?key)(\s*[:=]\s*)(["']?)([^\s"',;]+)/gi,
      (match, key: string, separator: string, quote: string, value: string) => {
        const trimmed = value.replace(/[;,)]+$/, "");
        const suffix = value.slice(trimmed.length);
        if (!looksCredentialish(trimmed)) {
          return match;
        }
        return `${key}${separator}${quote}${REDACTED}${suffix}`;
      },
    )
    .replace(/\b(sk-[A-Za-z0-9_-]{20,})\b/g, REDACTED)
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{6,}\b/g, REDACTED);
}

function looksCredentialish(value: string): boolean {
  const unquoted = value.replace(/^["']|["']$/g, "");
  if (SAFE_PLACEHOLDERS.has(unquoted.toLowerCase())) {
    return false;
  }
  return CREDENTIALISH_VALUES.test(unquoted);
}
