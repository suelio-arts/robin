import { MAX_REVIEW_PIECES, mapPool, reviewPieces, runReviewCore } from "./review-core";
import { CompletionLengthError, LLMClient } from "./llm-client";
import { createCouncilSeat } from "./council";
import { createPrimarySeat } from "./primary-seat";
import { SubscriptionLimitError } from "./subscription-limit";
import { currentStage, ReviewTimings } from "./review-timing";

describe("mapPool", () => {
  it("keeps at most the limit in flight, starts the next as one finishes, and keeps order", async () => {
    let inFlight = 0;
    let peak = 0;
    const finished: number[] = [];
    const signal = () => {
      let resolve!: () => void;
      const promise = new Promise<void>((done) => { resolve = done; });
      return {promise, resolve};
    };
    const items = Array.from({length: 5}, () => ({start: signal(), release: signal(), done: signal()}));
    const pending = mapPool(items, 2, async (item, index) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      item.start.resolve();
      await item.release.promise;
      inFlight -= 1;
      finished.push(index);
      item.done.resolve();
      return index * 10;
    });
    // Hold item 0 while the other slot drains; no wall-clock assumptions under host load.
    for (let index = 1; index < items.length; index++) {
      await items[index].start.promise;
      items[index].release.resolve();
      await items[index].done.promise;
    }
    items[0].release.resolve();
    const results = await pending;
    expect(results).toEqual([0, 10, 20, 30, 40]);
    expect(peak).toBe(2);
    // Item 0 is slow; items 2-4 run through the second slot without waiting for it.
    expect(finished).toEqual([1, 2, 3, 4, 0]);
  });

  it("rejects with the first failure", async () => {
    await expect(mapPool([1, 2, 3], 2, async (item) => {
      if (item === 2) throw new Error("piece 2 failed");
      return item;
    })).rejects.toThrow("piece 2 failed");
  });

  it("does not dispatch more pieces after a failure", async () => {
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => { release = resolve; });
    const started: number[] = [];
    const result = mapPool([0, 1, 2, 3], 2, async (item) => {
      started.push(item);
      if (item === 0) throw new Error("quota");
      await waiting;
      return item;
    });
    await expect(result).rejects.toThrow("quota");
    release();
    await waiting;
    expect(started).toEqual([0, 1]);
  });

  it.each([0, -1, 1.5, NaN])("rejects invalid concurrency %s", async (limit) => {
    await expect(mapPool([1], limit, async (item) => item)).rejects.toThrow("positive integer");
  });

  it("handles no items", async () => {
    await expect(mapPool([], 4, async () => 1)).resolves.toEqual([]);
  });
});


it("keeps both discovery passes and gates every piece together after parallel prior loading", async () => {
  const passes: string[] = [];
  let priorStarted = false;
  let release!: () => void;
  const firstPiece = new Promise<void>((resolve) => { release = resolve; });
  const seat = (model: string): LLMClient => ({
    chatCompletion: async (_system: string, input: string) => {
      const stage = currentStage();
      expect(priorStarted).toBe(true);
      if (stage?.stage === "final-gate") {
        expect(passes).toHaveLength(4);
        expect(input).toContain("earlier finding");
        expect(input).toContain('"file":"a.ts"');
        expect(input).toContain('"file":"b.ts"');
        const proof = {trigger: "call", path: "changed line", impact: "failure", evidence: "exact diff"};
        return {content: JSON.stringify({approved: {c1: proof, c2: proof}, rejected: {}, already_reported: {}})};
      }
      passes.push(`${model}:${stage?.piece}`);
      if (stage?.piece === 1) await firstPiece;
      else release();
      return {content: JSON.stringify({summary: "", high: [], medium: [{
        file: stage?.piece === 1 ? "a.ts" : "b.ts", line: 1, description: "A concrete failure",
      }], low: [], suggestions: []})};
    },
  } as unknown as LLMClient);
  const llm = seat("primary");
  const council = createCouncilSeat({llm: seat("council"), model: "council"});
  const result = await runReviewCore({
    git: {getFileContent: async () => "", getTreePaths: async () => [], searchPaths: async () => []},
    owner: "o", repo: "r", baseRef: "base", headRef: "head",
    reviewDiff: ["a.ts", "b.ts"].map((file) => `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -1 +1 @@\n-old\n+new\n`).join(""),
    maxDiffSize: 50000, pieceConcurrency: 2, reviewInstructions: "", jsonResponseMode: true,
    llm, council, timings: new ReviewTimings(),
    loadPriorFindings: async () => { priorStarted = true; return "earlier finding"; },
  });
  expect(result.pieces).toBe(2);
  expect(result.findings.medium.map(({file}) => file)).toEqual(["a.ts", "b.ts"]);
  expect(passes.sort()).toEqual(["council:1", "council:2", "primary:1", "primary:2"]);
  expect(council.gateVoted).toBe(true);
});

it("falls through a two-step primary fallback chain when subscription seats hit limits", async () => {
  const calls: string[] = [];
  const luna = {
    calls: [],
    chatCompletion: async () => {
      calls.push("luna");
      throw new SubscriptionLimitError("codex", "quota");
    },
    getMetrics: () => ({calls: 0, durationMs: 100, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0}),
  } as unknown as LLMClient;
  const personal = {
    calls: [],
    chatCompletion: async () => {
      calls.push("personal");
      throw new SubscriptionLimitError("codex", "quota");
    },
    getMetrics: () => ({calls: 0, durationMs: 200, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0}),
  } as unknown as LLMClient;
  const deepseek = {
    calls: [],
    chatCompletion: async () => {
      const stage = currentStage()?.stage ?? "unknown";
      calls.push(`deepseek:${stage}`);
      if (stage === "final-gate") {
        const proof = {trigger: "call", path: "changed line", impact: "failure", evidence: "exact diff"};
        return {content: JSON.stringify({approved: {c1: proof}, rejected: {}, already_reported: {}})};
      }
      return {content: JSON.stringify({summary: "", high: [{file: "a.ts", line: 1, description: "Real bug"}], medium: [], low: [], suggestions: []})};
    },
    getMetrics: () => ({calls: 3, durationMs: 500, inputTokens: 200, cachedInputTokens: 0, outputTokens: 40, reasoningOutputTokens: 0}),
  } as unknown as LLMClient;
  const primary = createPrimarySeat(
    {llm: luna, model: "luna-6-high-subscription"},
    [
      {llm: personal, model: "luna-6-personal-high-subscription"},
      {llm: deepseek, model: "deepseek-v4.1-flash-deploy"},
    ]
  );
  const result = await runReviewCore({
    git: {getFileContent: async () => "", getTreePaths: async () => [], searchPaths: async () => []},
    owner: "o", repo: "r", baseRef: "base", headRef: "head",
    reviewDiff: "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-old\n+new\n",
    maxDiffSize: 50000, pieceConcurrency: 2, reviewInstructions: "", jsonResponseMode: true,
    llm: primary, timings: new ReviewTimings(),
    loadPriorFindings: async () => "",
  });
  expect(primary.model).toBe("deepseek-v4.1-flash-deploy");
  expect(primary.replaced.map(({model}) => model)).toEqual([
    "luna-6-high-subscription",
    "luna-6-personal-high-subscription",
  ]);
  expect(calls).toContain("luna");
  expect(calls).toContain("personal");
  expect(calls).toContain("deepseek:discovery");
  expect(calls).toContain("deepseek:final-gate");
  expect(result.findings.high).toHaveLength(1);
});

describe("reviewPieces", () => {
  const fileDiff = (file: string, lines: number) =>
    `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -1,${lines} +0,0 @@\n${"-// gone\n".repeat(lines)}`;
  const diffOf = (files: number, lines = 1) =>
    Array.from({length: files}, (_, index) => fileDiff(`src/f${String(index).padStart(4, "0")}.ts`, lines)).join("");

  it("keeps one piece per file while the pull request fits the piece limit", () => {
    const diff = diffOf(MAX_REVIEW_PIECES);
    expect(reviewPieces(diff, 50000)).toEqual(Array.from({length: MAX_REVIEW_PIECES}, (_, index) =>
      fileDiff(`src/f${String(index).padStart(4, "0")}.ts`, 1)));
  });

  it.each([[MAX_REVIEW_PIECES + 1, 1], [503, 54], [5000, 40]])("packs %i files into at most the piece limit, every file in path order", (files, lines) => {
    const diff = diffOf(files, lines);
    const pieces = reviewPieces(diff, 50000);
    expect(pieces.length).toBeLessThanOrEqual(MAX_REVIEW_PIECES);
    expect(pieces.join("")).toBe(diff);
  });
});

describe("review round policy", () => {
  const sampleDiff = "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-old\n+new\n";
  const git = {getFileContent: async () => "", getTreePaths: async () => [], searchPaths: async () => []};

  it("injects round 2 recheck-only scope into discovery and final gate and omits low/suggestions", async () => {
    const seen: Array<{stage: string; system: string; input: string}> = [];
    const llm = {
      chatCompletion: async (system: string, input: string) => {
        const stage = currentStage()?.stage ?? "unknown";
        seen.push({stage, system, input});
        if (stage === "final-gate") {
          const proof = {trigger: "call", path: "changed line", impact: "failure", evidence: "exact diff"};
          return {content: JSON.stringify({approved: {c1: proof, c2: proof}, rejected: {}, already_reported: {}})};
        }
        return {
          content: JSON.stringify({
            summary: "",
            high: [{file: "a.ts", line: 1, description: "High bug"}],
            medium: [{file: "a.ts", line: 1, description: "Medium bug"}],
            low: [{file: "a.ts", line: 1, description: "Nit"}],
            suggestions: [{file: "a.ts", line: 1, description: "Style suggestion"}],
          }),
        };
      },
    } as unknown as LLMClient;

    const result = await runReviewCore({
      git, owner: "o", repo: "r", baseRef: "base", headRef: "head",
      reviewDiff: sampleDiff, maxDiffSize: 50000, pieceConcurrency: 2,
      reviewInstructions: "", jsonResponseMode: true, llm, timings: new ReviewTimings(),
      reviewRound: 2, hasUnresolvedShowstopper: false,
      loadPriorFindings: async () => "a.ts:1: **Robin** — :warning: MEDIUM\n\nPrior medium finding",
    });

    expect(result.capped).toBeUndefined();
    const discovery = seen.filter((s) => s.stage === "discovery");
    const gate = seen.filter((s) => s.stage === "final-gate");
    expect(discovery.length).toBeGreaterThan(0);
    expect(gate).toHaveLength(1);
    for (const call of discovery) {
      expect(call.system).toContain("FOLLOW-UP REVIEW ROUND 2");
      expect(call.system).toContain("ONLY recheck the prior Robin findings and lines changed");
      expect(call.input).toContain("Prior medium finding");
    }
    expect(gate[0].system).toContain("FOLLOW-UP REVIEW ROUND 2");
    expect(gate[0].input).not.toContain("Style suggestion");
    expect(result.findings.high).toHaveLength(1);
    expect(result.findings.medium).toHaveLength(1);
    expect(result.findings.low).toHaveLength(0);
    expect(result.findings.suggestions).toHaveLength(0);
  });

  it("restricts round 3 to showstoppers (high) only", async () => {
    const seen: Array<{stage: string; system: string; input: string}> = [];
    const llm = {
      chatCompletion: async (system: string, input: string) => {
        const stage = currentStage()?.stage ?? "unknown";
        seen.push({stage, system, input});
        if (stage === "final-gate") {
          const proof = {trigger: "call", path: "changed line", impact: "failure", evidence: "exact diff"};
          return {content: JSON.stringify({approved: {c1: proof}, rejected: {}, already_reported: {}})};
        }
        return {
          content: JSON.stringify({
            summary: "",
            high: [{file: "a.ts", line: 1, description: "Showstopper bug"}],
            medium: [{file: "a.ts", line: 1, description: "Non-blocking medium"}],
            low: [{file: "a.ts", line: 1, description: "Nit"}],
            suggestions: [],
          }),
        };
      },
    } as unknown as LLMClient;

    const result = await runReviewCore({
      git, owner: "o", repo: "r", baseRef: "base", headRef: "head",
      reviewDiff: sampleDiff, maxDiffSize: 50000, pieceConcurrency: 2,
      reviewInstructions: "", jsonResponseMode: true, llm, timings: new ReviewTimings(),
      reviewRound: 3, hasUnresolvedShowstopper: false,
      loadPriorFindings: async () => "a.ts:1: **Robin** — :rotating_light: HIGH\n\nPrior high",
    });

    const discovery = seen.filter((s) => s.stage === "discovery");
    const gate = seen.filter((s) => s.stage === "final-gate");
    expect(discovery[0].system).toContain("FOLLOW-UP REVIEW ROUND 3");
    expect(discovery[0].system).toContain("showstoppers (`high` severity) ONLY");
    expect(gate[0].system).toContain("FOLLOW-UP REVIEW ROUND 3");
    expect(gate[0].input).not.toContain("Non-blocking medium");
    expect(result.findings.high).toHaveLength(1);
    expect(result.findings.medium).toHaveLength(0);
    expect(result.findings.low).toHaveLength(0);
    expect(result.findings.suggestions).toHaveLength(0);
  });

  it("caps review at round >3 without LLM calls when no unresolved showstopper exists", async () => {
    const chatCompletion = jest.fn();
    const llm = {chatCompletion} as unknown as LLMClient;

    const result = await runReviewCore({
      git, owner: "o", repo: "r", baseRef: "base", headRef: "head",
      reviewDiff: sampleDiff, maxDiffSize: 50000, pieceConcurrency: 2,
      reviewInstructions: "", jsonResponseMode: true, llm, timings: new ReviewTimings(),
      reviewRound: 4, hasUnresolvedShowstopper: false,
      loadPriorFindings: async () => "",
    });

    expect(chatCompletion).not.toHaveBeenCalled();
    expect(result.capped).toBe(true);
    expect(result.pieces).toBe(0);
    expect(result.findings.high).toHaveLength(0);
    expect(result.findings.summary).toContain("3-round review cap");
  });

  it("allows round >3 showstopper-only recheck when an unresolved high showstopper remains", async () => {
    const seen: Array<{stage: string; system: string}> = [];
    const llm = {
      chatCompletion: async (system: string) => {
        const stage = currentStage()?.stage ?? "unknown";
        seen.push({stage, system});
        if (stage === "final-gate") {
          const proof = {trigger: "call", path: "changed line", impact: "failure", evidence: "exact diff"};
          return {content: JSON.stringify({approved: {c1: proof}, rejected: {}, already_reported: {}})};
        }
        return {
          content: JSON.stringify({
            summary: "",
            high: [{file: "a.ts", line: 1, description: "Still-present showstopper"}],
            medium: [{file: "a.ts", line: 1, description: "Should be dropped"}],
            low: [],
            suggestions: [],
          }),
        };
      },
    } as unknown as LLMClient;

    const result = await runReviewCore({
      git, owner: "o", repo: "r", baseRef: "base", headRef: "head",
      reviewDiff: sampleDiff, maxDiffSize: 50000, pieceConcurrency: 2,
      reviewInstructions: "", jsonResponseMode: true, llm, timings: new ReviewTimings(),
      reviewRound: 4, hasUnresolvedShowstopper: true,
      loadPriorFindings: async () => "a.ts:1: **Robin** — :rotating_light: HIGH\n\nUnresolved showstopper",
    });

    expect(result.capped).toBeUndefined();
    expect(seen.some((s) => s.stage === "discovery" && s.system.includes("FOLLOW-UP REVIEW ROUND 4"))).toBe(true);
    expect(seen.some((s) => s.stage === "final-gate" && s.system.includes("FOLLOW-UP REVIEW ROUND 4"))).toBe(true);
    expect(result.findings.high).toHaveLength(1);
    expect(result.findings.medium).toHaveLength(0);
  });

  it("injects lastReviewedSha incremental diff into round 2+ discovery and final gate", async () => {
    const seen: Array<{stage: string; input: string}> = [];
    const llm = {
      chatCompletion: async (_system: string, input: string) => {
        const stage = currentStage()?.stage ?? "unknown";
        seen.push({stage, input});
        if (stage === "final-gate") {
          const proof = {trigger: "call", path: "changed line", impact: "failure", evidence: "exact diff"};
          return {content: JSON.stringify({approved: {c1: proof}, rejected: {}, already_reported: {}})};
        }
        return {
          content: JSON.stringify({
            summary: "",
            high: [{file: "a.ts", line: 1, description: "Regression in fix"}],
            medium: [],
            low: [],
            suggestions: [],
          }),
        };
      },
    } as unknown as LLMClient;

    const prevSha = "1111111222222233333334444444555555566666";
    const headSha = "aaaaaaa222222233333334444444555555566666";
    const incDiff = "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-prevFix\n+newFix\n";

    await runReviewCore({
      git, owner: "o", repo: "r", baseRef: "base", headRef: headSha,
      reviewDiff: sampleDiff, maxDiffSize: 50000, pieceConcurrency: 2,
      reviewInstructions: "", jsonResponseMode: true, llm, timings: new ReviewTimings(),
      reviewRound: 2, hasUnresolvedShowstopper: false,
      lastReviewedSha: prevSha,
      incrementalDiff: incDiff,
      loadPriorFindings: async () => "a.ts:1: **Robin** — :rotating_light: HIGH\n\nPrior issue",
    });

    const discovery = seen.filter((s) => s.stage === "discovery");
    const gate = seen.filter((s) => s.stage === "final-gate");
    expect(discovery.length).toBeGreaterThan(0);
    expect(gate).toHaveLength(1);
    for (const call of [...discovery, ...gate]) {
      expect(call.input).toContain("CHANGES SINCE PREVIOUS ROBIN REVIEW (1111111..aaaaaaa");
      expect(call.input).toContain("+newFix");
    }
  });
});

describe("review overflow splitting", () => {
  const proof = {trigger: "call", path: "changed line", impact: "failure", evidence: "exact diff"};
  const filesDiff = (files: string[]) => files.map((file) =>
    `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -1 +1 @@\n-old\n+new\n`).join("");
  const candidateIds = (input: string) =>
    [...new Set((input.match(/"id":"(c\d+)"/g) ?? []).map((match) => match.slice(6, -1)))];
  const approveAll = (input: string) => JSON.stringify({
    approved: Object.fromEntries(candidateIds(input).map((id) => [id, proof])),
    rejected: {},
    already_reported: {},
  });

  it("splits a multi-file piece on CompletionLengthError and merges findings from every file", async () => {
    const files = Array.from({length: MAX_REVIEW_PIECES + 1}, (_, index) =>
      `src/f${String(index).padStart(4, "0")}.ts`);
    const first = files[0];
    const last = files[files.length - 1];
    const llm = {
      chatCompletion: async (_system: string, input: string) => {
        const stage = currentStage()?.stage;
        if (stage === "final-gate") return {content: approveAll(input)};
        if (input.includes(first) && input.includes(last)) {
          throw new CompletionLengthError(`finish_reason='length' for ${first}..${last}`);
        }
        const file = input.includes(first) ? first : last;
        return {content: JSON.stringify({summary: "", high: [], medium: [{
          file, line: 1, description: `Concrete failure in ${file}`,
        }], low: [], suggestions: []})};
      },
    } as unknown as LLMClient;

    const result = await runReviewCore({
      git: {getFileContent: async () => "", getTreePaths: async () => [], searchPaths: async () => []},
      owner: "o", repo: "r", baseRef: "base", headRef: "head",
      reviewDiff: filesDiff(files), maxDiffSize: 50000, pieceConcurrency: 2,
      reviewInstructions: "", jsonResponseMode: true, llm, timings: new ReviewTimings(),
      loadPriorFindings: async () => "",
    });

    expect(result.pieces).toBe(1);
    expect(result.findings.medium.map(({file}) => file).sort()).toEqual([first, last].sort());
  });

  it("recursively splits a single-file piece by hunks and merges every finding", async () => {
    const header = "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n";
    const hunk = (name: string) => `@@ -1 +1 @@\n+const ${name} = "${"x".repeat(50)}";\n`;
    const markers = ["first-hunk-change", "second-hunk-change", "third-hunk-change"];
    const reviewDiff = header + markers.map(hunk).join("");
    const llm = {
      chatCompletion: async (_system: string, input: string) => {
        const stage = currentStage()?.stage;
        if (stage === "final-gate") return {content: approveAll(input)};
        const present = markers.filter((marker) => input.includes(marker));
        if (present.length > 1) throw new CompletionLengthError("finish_reason='length'");
        return {content: JSON.stringify({summary: "", high: [], medium: present.map((marker) => ({
          file: "a.ts", line: 1, description: `Finding ${marker}`,
        })), low: [], suggestions: []})};
      },
    } as unknown as LLMClient;

    const result = await runReviewCore({
      git: {getFileContent: async () => "", getTreePaths: async () => [], searchPaths: async () => []},
      owner: "o", repo: "r", baseRef: "base", headRef: "head",
      reviewDiff, maxDiffSize: 50000, pieceConcurrency: 2,
      reviewInstructions: "", jsonResponseMode: true, llm, timings: new ReviewTimings(),
      loadPriorFindings: async () => "",
    });

    expect(result.findings.medium.map(({description}) => description).sort())
      .toEqual(markers.map((marker) => `Finding ${marker}`).sort());
  });

  it("fails fast with CompletionLengthError when a leaf cannot be split", async () => {
    const llm = {
      chatCompletion: async () => {
        throw new CompletionLengthError("finish_reason='length'");
      },
    } as unknown as LLMClient;
    const tiny = "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-a\n+b\n";

    await expect(runReviewCore({
      git: {getFileContent: async () => "", getTreePaths: async () => [], searchPaths: async () => []},
      owner: "o", repo: "r", baseRef: "base", headRef: "head",
      reviewDiff: tiny, maxDiffSize: 50000, pieceConcurrency: 2,
      reviewInstructions: "", jsonResponseMode: true, llm, timings: new ReviewTimings(),
      loadPriorFindings: async () => "",
    })).rejects.toBeInstanceOf(CompletionLengthError);
  });

  it("splits precision gate candidates on CompletionLengthError and merges approved findings", async () => {
    const reviewDiff = filesDiff(["a.ts", "b.ts"]);
    let gateCalls = 0;
    const llm = {
      chatCompletion: async (_system: string, input: string) => {
        const stage = currentStage()?.stage;
        if (stage === "final-gate") {
          gateCalls += 1;
          const ids = candidateIds(input);
          if (ids.length > 1) throw new CompletionLengthError("finish_reason='length'");
          return {content: JSON.stringify({approved: Object.fromEntries(ids.map((id) => [id, proof])),
            rejected: {}, already_reported: {}})};
        }
        const file = input.includes("a.ts") ? "a.ts" : "b.ts";
        return {content: JSON.stringify({summary: "", high: [], medium: [{
          file, line: 1, description: `Concrete failure in ${file}`,
        }], low: [], suggestions: []})};
      },
    } as unknown as LLMClient;

    const result = await runReviewCore({
      git: {getFileContent: async () => "", getTreePaths: async () => [], searchPaths: async () => []},
      owner: "o", repo: "r", baseRef: "base", headRef: "head",
      reviewDiff, maxDiffSize: 50000, pieceConcurrency: 2,
      reviewInstructions: "", jsonResponseMode: true, llm, timings: new ReviewTimings(),
      loadPriorFindings: async () => "",
    });

    expect(gateCalls).toBe(3);
    expect(result.findings.medium.map(({file}) => file).sort()).toEqual(["a.ts", "b.ts"]);
  });
});
