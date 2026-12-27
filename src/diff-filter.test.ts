import { chunkDiffByFile, DEFAULT_SKIP_PATH_PATTERNS, filterDiff, isWhitespaceOnlyDiff, matchPathPattern, selectDiffFiles, shouldSkipPath, splitDiffIntoFiles, splitPieceDiff } from "./diff-filter";

describe("matchPathPattern", () => {
  it("matches lockfiles and dist paths", () => {
    expect(matchPathPattern("**/package-lock.json", "frontend/package-lock.json")).toBe(true);
    expect(matchPathPattern("**/dist/**", "dist/index.js")).toBe(true);
    expect(matchPathPattern("**/*.min.js", "public/app.min.js")).toBe(true);
    expect(matchPathPattern("src/**", "src/index.ts")).toBe(true);
  });
});

describe("filterDiff", () => {
  it("selects quoted Git paths by their decoded destination name", () => {
    const quoted = 'diff --git "a/old/caf\\303\\251 name.ts" "b/studio/new/caf\\303\\251 name.ts"\n--- "a/old/caf\\303\\251 name.ts"\n+++ "b/studio/new/caf\\303\\251 name.ts"\n@@ -1 +1 @@\n-old\n+new\n';
    expect(selectDiffFiles(quoted, new Set(["studio/new/café name.ts"]))).toBe(quoted);
    expect(selectDiffFiles(quoted, new Set(["studio/other.ts"]))).toBe("");
  });

  it("removes skipped file hunks from a unified diff", () => {
    const diff = [
      "diff --git a/package-lock.json b/package-lock.json",
      "index 111..222 100644",
      "--- a/package-lock.json",
      "+++ b/package-lock.json",
      "@@ -1 +1 @@",
      "-old",
      "+new",
      "diff --git a/src/app.ts b/src/app.ts",
      "index 333..444 100644",
      "--- a/src/app.ts",
      "+++ b/src/app.ts",
      "@@ -1 +1 @@",
      "-const x = 1;",
      "+const x = 2;",
    ].join("\n");

    const { filtered, removedFiles } = filterDiff(diff);

    expect(removedFiles).toEqual(["package-lock.json"]);
    expect(filtered).toContain("src/app.ts");
    expect(filtered).not.toContain("package-lock.json");
  });

  it("honors extra skip patterns from repo config", () => {
    const diff = [
      "diff --git a/generated/out.ts b/generated/out.ts",
      "index 111..222 100644",
      "--- a/generated/out.ts",
      "+++ b/generated/out.ts",
      "@@ -1 +1 @@",
      "+export {}",
    ].join("\n");

    const { filtered, removedFiles } = filterDiff(diff, ["**/generated/**"]);
    expect(removedFiles).toEqual(["generated/out.ts"]);
    expect(filtered.trim()).toBe("");
  });
});

describe("shouldSkipPath", () => {
  it("combines default and custom patterns", () => {
    expect(shouldSkipPath("yarn.lock", DEFAULT_SKIP_PATH_PATTERNS)).toBe(true);
    expect(shouldSkipPath("src/index.ts", ["**/generated/**"])).toBe(false);
    expect(shouldSkipPath("generated/out.ts", ["**/generated/**"])).toBe(true);
  });

  it("skips common non-JS ecosystem lockfiles by default", () => {
    expect(shouldSkipPath("Cargo.lock", DEFAULT_SKIP_PATH_PATTERNS)).toBe(true);
    expect(shouldSkipPath("crates/foo/Cargo.lock", DEFAULT_SKIP_PATH_PATTERNS)).toBe(true);
    expect(shouldSkipPath("Gemfile.lock", DEFAULT_SKIP_PATH_PATTERNS)).toBe(true);
    expect(shouldSkipPath("poetry.lock", DEFAULT_SKIP_PATH_PATTERNS)).toBe(true);
  });

  it("keeps vendor patches and generator fixtures reviewable unless explicitly excluded", () => {
    expect(shouldSkipPath("web/qr/800/vendor/three/0.185.1/three.module.js", DEFAULT_SKIP_PATH_PATTERNS)).toBe(false);
    expect(shouldSkipPath("vendor/github.com/pkg/errors/errors.go", DEFAULT_SKIP_PATH_PATTERNS)).toBe(false);
    expect(shouldSkipPath("src/vendors/catalog.ts", DEFAULT_SKIP_PATH_PATTERNS)).toBe(false);
  });
});

describe("isWhitespaceOnlyDiff", () => {
  it("skips formatting-only changes without hiding changed text", () => {
    expect(isWhitespaceOnlyDiff("diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-  value  \n+    value\n")).toBe(true);
    expect(isWhitespaceOnlyDiff("diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-const value = 1\n+const value = 2\n")).toBe(false);
    expect(isWhitespaceOnlyDiff("diff --git a/a.sh b/a.sh\nold mode 100644\nnew mode 100755\n")).toBe(false);
  });
});

describe("chunkDiffByFile", () => {
  it("keeps later files instead of truncating the whole pull request", () => {
    const diff = [
      "diff --git a/a.ts b/a.ts\n+++ b/a.ts\n@@ -0,0 +1 @@\n+first\n",
      "diff --git a/b.ts b/b.ts\n+++ b/b.ts\n@@ -0,0 +1 @@\n+second\n",
    ].join("");

    const chunks = chunkDiffByFile(diff, 70);

    expect(chunks).toHaveLength(2);
    expect(chunks[0]).toContain("a.ts");
    expect(chunks[1]).toContain("b.ts");
  });

  it("paginates every hunk of an oversized file", () => {
    const diff = [
      "diff --git a/large.ts b/large.ts\n+++ b/large.ts\n",
      "@@ -1 +1 @@\n+first-change\n",
      `@@ -2 +2 @@\n+${"middle".repeat(20)}\n`,
      "@@ -3 +3 @@\n+last-change\n",
    ].join("");

    const chunks = chunkDiffByFile(diff, 100);

    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every((chunk) => chunk.length <= 100)).toBe(true);
    expect(chunks.join("\n")).toContain("first-change");
    expect(chunks.join("\n")).toContain("last-change");
    expect(chunks.every((chunk) => chunk.startsWith("diff --git a/large.ts b/large.ts"))).toBe(true);
  });

  it("rejects a chunk limit that cannot preserve the complete file header", () => {
    const header = "diff --git a/large.ts b/large.ts\n+++ b/large.ts\n";
    const diff = `${header}@@ -1 +1 @@\n+change\n`;

    expect(() => chunkDiffByFile(diff, header.length)).toThrow(/must exceed.*diff header/);
    const chunks = chunkDiffByFile(diff, header.length + 1);
    expect(chunks).not.toHaveLength(0);
    expect(chunks.every((chunk) => chunk.startsWith(header))).toBe(true);
    expect(chunks.every((chunk) => chunk.length <= header.length + 1)).toBe(true);
    expect(chunks.map((chunk) => chunk.slice(header.length)).join("")).toContain("+change");
  });
});

describe("splitPieceDiff", () => {
  const fileDiff = (name: string, body: string) =>
    `diff --git a/${name} b/${name}\n--- a/${name}\n+++ b/${name}\n@@ -1 +1 @@\n-${body}-old\n+${body}-new\n`;

  it("partitions a multi-file piece into balanced halves with every file in exactly one half", () => {
    const pieces = ["a.ts", "b.ts", "c.ts", "d.ts"].map((name, index) => fileDiff(name, `line-${index}-${"x".repeat(index * 10)}`));
    const piece = pieces.join("");
    const split = splitPieceDiff(piece);
    expect(split).not.toBeNull();
    const [left, right] = split!;
    expect(left.length).toBeLessThan(piece.length);
    expect(right.length).toBeLessThan(piece.length);
    expect(left + right).toBe(piece);
    expect(splitDiffIntoFiles(left).map(({path}) => path)).toEqual(["a.ts", "b.ts"]);
    expect(splitDiffIntoFiles(right).map(({path}) => path)).toEqual(["c.ts", "d.ts"]);
    expect([...splitDiffIntoFiles(left), ...splitDiffIntoFiles(right)].map(({content}) => content).join("")).toBe(piece);
  });

  it("splits a single oversized file by hunks into two shorter halves", () => {
    const header = "diff --git a/large.ts b/large.ts\n--- a/large.ts\n+++ b/large.ts\n";
    const hunk = (name: string) => `@@ -1 +1 @@\n+const ${name} = "${"x".repeat(60)}";\n`;
    const piece = header + hunk("first") + hunk("second") + hunk("third");
    const split = splitPieceDiff(piece);
    expect(split).not.toBeNull();
    const [left, right] = split!;
    expect(left.length).toBeLessThan(piece.length);
    expect(right.length).toBeLessThan(piece.length);
    expect(left).toContain("const first");
    expect(left).not.toContain("const third");
    expect(right).toContain("const second");
    expect(right).toContain("const third");
    expect(left.startsWith(header)).toBe(true);
    expect(right).toContain(header);
  });

  it("returns null for an indivisible single-file piece or empty input", () => {
    expect(splitPieceDiff("")).toBeNull();
    const tiny = "diff --git a/tiny.ts b/tiny.ts\n--- a/tiny.ts\n+++ b/tiny.ts\n@@ -1 +1 @@\n-a\n+b\n";
    expect(splitPieceDiff(tiny)).toBeNull();
  });
});

describe("chunkOversizedFile line boundaries", () => {
  const header = "diff --git a/f b/f\n--- a/f\n+++ b/f\n";

  it("never bisects a line when a newline boundary exists", () => {
    const line = "+" + "x".repeat(39) + "\n";
    const hunk = "@@ -1,20 +1,20 @@\n" + line.repeat(20);
    const chunks = chunkDiffByFile(header + hunk, header.length + 200);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      const payload = chunk.slice(header.length);
      if (!payload) continue;
      // Every chunk must end on a line boundary, so no line is ever bisected.
      expect(payload.endsWith("\n")).toBe(true);
    }
    expect(chunks.map((c) => c.slice(header.length)).join("")).toBe(hunk);
  });

  it("still splits a single line that genuinely exceeds the limit", () => {
    const hunk = "@@ -1 +1 @@\n+" + "y".repeat(500) + "\n";
    const chunks = chunkDiffByFile(header + hunk, header.length + 100);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.map((c) => c.slice(header.length)).join("")).toBe(hunk);
  });

  it("never emits a chunk longer than the limit", () => {
    const hunk = "@@ -1,30 +1,30 @@\n" + ("+" + "z".repeat(29) + "\n").repeat(30);
    const limit = header.length + 97;
    for (const chunk of chunkDiffByFile(header + hunk, limit)) {
      expect(chunk.length).toBeLessThanOrEqual(limit);
    }
  });
});
