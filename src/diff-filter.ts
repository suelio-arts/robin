import { changedHeadPaths } from "./contract-discovery";

export const DEFAULT_SKIP_PATH_PATTERNS = [
  "**/package-lock.json",
  "**/yarn.lock",
  "**/pnpm-lock.yaml",
  "**/Cargo.lock",
  "**/Gemfile.lock",
  "**/poetry.lock",
  "**/*.min.js",
  "**/*.min.css",
  "**/dist/**",
  "**/node_modules/**",
];

export function matchPathPattern(pattern: string, filePath: string): boolean {
  const normalized = filePath.replace(/^\.\//, "");

  if (pattern.startsWith("**/") && pattern.endsWith("/**")) {
    const segment = pattern.slice(3, -3);
    return normalized === segment || normalized.startsWith(`${segment}/`) || normalized.includes(`/${segment}/`);
  }

  if (pattern.startsWith("**/") && !pattern.slice(3).includes("*")) {
    const suffix = pattern.slice(3);
    return normalized === suffix || normalized.endsWith(`/${suffix}`);
  }

  if (pattern.endsWith("/**")) {
    const prefix = pattern.slice(0, -3);
    return normalized === prefix || normalized.startsWith(`${prefix}/`);
  }

  if (pattern.includes("*")) {
    const regex = new RegExp(
      `^${pattern
        .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
        .replace(/\/\*\*\//g, "/(?:.*/)?")
        .replace(/\*\*\//g, "(?:.*/)?")
        .replace(/\*\*/g, ".*")
        .replace(/\*/g, "[^/]*")}$`
    );
    return regex.test(normalized);
  }

  return normalized === pattern || normalized.endsWith(`/${pattern}`);
}

export function shouldSkipPath(filePath: string, patterns: string[]): boolean {
  return patterns.some((pattern) => matchPathPattern(pattern, filePath));
}

export function splitDiffIntoFiles(diff: string): Array<{ path: string; content: string }> {
  const parts = diff.split(/^diff --git /m);
  const files: Array<{ path: string; content: string }> = [];

  for (const part of parts) {
    if (!part.trim()) continue;

    const headerLine = part.split("\n")[0] || "";
    const match = headerLine.match(/a\/(.+?) b\/(.+)$/);
    const path = match ? match[2] : headerLine;
    files.push({ path, content: `diff --git ${part}` });
  }

  return files;
}

export function selectDiffFiles(diff: string, selectedPaths: Set<string>): string {
  if (selectedPaths.size === 0) return diff;
  return splitDiffIntoFiles(diff)
    .filter(({content}) => changedHeadPaths(content).some((path) => selectedPaths.has(path)))
    .map(({content}) => content)
    .join("");
}

export function filterDiff(
  diff: string,
  extraSkipPatterns: string[] = []
): { filtered: string; removedFiles: string[] } {
  const patterns = [...DEFAULT_SKIP_PATH_PATTERNS, ...extraSkipPatterns];
  const files = splitDiffIntoFiles(diff);
  const removedFiles: string[] = [];
  const kept: string[] = [];

  for (const file of files) {
    if (shouldSkipPath(file.path, patterns)) {
      removedFiles.push(file.path);
    } else {
      kept.push(file.content);
    }
  }

  return { filtered: kept.join(""), removedFiles };
}

export function isWhitespaceOnlyDiff(diff: string): boolean {
  const changed = (prefix: "+" | "-") => diff.split("\n")
    .filter((line) => line.startsWith(prefix) && !line.startsWith(prefix.repeat(3)))
    .map((line) => line.slice(1).trim())
    .filter(Boolean);
  const added = changed("+");
  const removed = changed("-");
  return added.length + removed.length > 0 && JSON.stringify(added) === JSON.stringify(removed);
}

export function chunkDiffByFile(diff: string, maxChunkSize: number): string[] {
  const chunks: string[] = [];
  let current = "";

  for (const file of splitDiffIntoFiles(diff)) {
    if (current && current.length + file.content.length > maxChunkSize) {
      chunks.push(current);
      current = "";
    }
    if (file.content.length > maxChunkSize) {
      chunks.push(...chunkOversizedFile(file.content, maxChunkSize));
    } else {
      current += file.content;
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

/**
 * Splits a piece into two balanced, non-empty halves so an overflow can be
 * retried without losing any changed file. Returns null when indivisible.
 */
export function splitPieceDiff(piece: string): [string, string] | null {
  const files = splitDiffIntoFiles(piece);
  if (files.length === 0) return null;
  if (files.length > 1) {
    let bestIndex = 1;
    let bestDelta = Infinity;
    for (let k = 1; k < files.length; k++) {
      const leftLen = files.slice(0, k).reduce((sum, file) => sum + file.content.length, 0);
      const rightLen = files.slice(k).reduce((sum, file) => sum + file.content.length, 0);
      const delta = Math.abs(leftLen - rightLen);
      if (delta < bestDelta) {
        bestDelta = delta;
        bestIndex = k;
      }
    }
    return [
      files.slice(0, bestIndex).map(({content}) => content).join(""),
      files.slice(bestIndex).map(({content}) => content).join(""),
    ];
  }
  let chunks: string[];
  try {
    chunks = chunkOversizedFile(files[0].content, Math.ceil(files[0].content.length / 2));
  } catch (error) {
    if (error instanceof RangeError) return null;
    throw error;
  }
  if (chunks.length < 2) return null;
  let bestIndex = 1;
  let bestDelta = Infinity;
  for (let k = 1; k < chunks.length; k++) {
    const leftLen = chunks.slice(0, k).reduce((sum, chunk) => sum + chunk.length, 0);
    const rightLen = chunks.slice(k).reduce((sum, chunk) => sum + chunk.length, 0);
    const delta = Math.abs(leftLen - rightLen);
    if (delta < bestDelta) {
      bestDelta = delta;
      bestIndex = k;
    }
  }
  const left = chunks.slice(0, bestIndex).join("");
  const right = chunks.slice(bestIndex).join("");
  if (!left || !right || left.length >= piece.length || right.length >= piece.length) return null;
  return [left, right];
}

function chunkOversizedFile(content: string, maxChunkSize: number): string[] {
  const firstHunk = content.search(/^@@ /m);
  const header = firstHunk === -1 ? "" : content.slice(0, firstHunk);
  const bodies = firstHunk === -1
    ? [content]
    : content.slice(firstHunk).split(/(?=^@@ )/m).filter(Boolean);
  if (header && maxChunkSize <= header.length) {
    throw new RangeError(`maxChunkSize must exceed the ${header.length}-character diff header`);
  }
  const prefix = header;
  const bodyLimit = Math.max(1, maxChunkSize - prefix.length);
  const pages: string[] = [];
  let page = prefix;

  const flush = () => {
    if (page.length > prefix.length || (prefix === "" && page)) pages.push(page);
    page = prefix;
  };

  for (const body of bodies) {
    if (body.length > bodyLimit) {
      flush();
      // Cut on newline boundaries. A raw slice can bisect a long line, and the
      // model then sees half a regex or string literal and reports it as
      // unparseable — a false positive with no cause visible in the source.
      // Fall back to a hard cut only when one line genuinely exceeds the limit.
      let offset = 0;
      while (offset < body.length) {
        let end = offset + bodyLimit;
        if (end < body.length) {
          // Search from end-1: lastIndexOf is inclusive of its start index, so
          // searching from `end` could return `end` and push the chunk one
          // character past bodyLimit.
          const boundary = body.lastIndexOf("\n", end - 1);
          if (boundary >= offset) end = boundary + 1;
        }
        pages.push(prefix + body.slice(offset, end));
        offset = end;
      }
      continue;
    }
    if (page.length + body.length > maxChunkSize) flush();
    page += body;
  }
  flush();
  return pages;
}
