import path from "node:path";

export function toPosixPath(filePath: string): string {
  return filePath.split(path.sep).join("/");
}

export function matchesAnyPattern(filePath: string, patterns: string[]): boolean {
  const normalised = toPosixPath(filePath);
  return patterns.some((pattern) => matchesGlob(normalised, pattern));
}

export function matchesGlob(filePath: string, pattern: string): boolean {
  const normalisedPattern = toPosixPath(pattern);
  return globToRegExp(normalisedPattern).test(filePath) || tryWithoutLeadingGlobstar(filePath, normalisedPattern);
}

function tryWithoutLeadingGlobstar(filePath: string, pattern: string): boolean {
  if (!pattern.startsWith("**/")) {
    return false;
  }
  return globToRegExp(pattern.slice(3)).test(filePath);
}

function globToRegExp(pattern: string): RegExp {
  let output = "^";
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index];
    const next = pattern[index + 1];
    if (char === "*" && next === "*") {
      output += ".*";
      index += 1;
    } else if (char === "*") {
      output += "[^/]*";
    } else {
      output += escapeRegExp(char);
    }
  }
  output += "$";
  return new RegExp(output);
}

function escapeRegExp(char: string): string {
  return /[\\^$+?.()|[\]{}]/.test(char) ? `\\${char}` : char;
}

