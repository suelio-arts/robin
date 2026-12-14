import { JevClient, JevHttpError, JevResponseError, resolveJevApiKey } from "./jev-client";
import {
  deduplicateApprovedWithJev,
  parseRobinJevMode,
  triagePieceWithJev,
  verifyCandidateWithJev,
} from "./jev-triage";
import { formatJevReceipt, runReviewCore } from "./review-core";
import { ReviewTimings } from "./review-timing";
import type { ChatSeat } from "./primary-seat";

function mockJevFetch(handler: (body: { state: string; questions: Record<string, { type: string }> }) => { status?: number; json?: unknown; throwErr?: Error }): typeof fetch {
  return (async (_url: unknown, init?: RequestInit) => {
    const parsed = JSON.parse(String(init?.body || "{}"));
    const out = handler(parsed);
    if (out.throwErr) throw out.throwErr;
    const status = out.status ?? 200;
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () => out.json,
      text: async () => JSON.stringify(out.json ?? ""),
    } as Response;
  }) as typeof fetch;
}

describe("JevClient strict retry and validation", () => {
  test("fails fast on 401 without retrying", async () => {
    let calls = 0;
    const client = new JevClient({
      apiKey: "test-key",
      maxAttempts: 3,
      fetchImpl: mockJevFetch(() => {
        calls += 1;
        return { status: 401, json: { error: "unauthorized" } };
      }),
    });
    await expect(client.ask("state", {
      q: { type: "choice", criteria: { yes: "y", no: "n" }, instructions: "pick" },
    })).rejects.toThrow(JevHttpError);
    expect(calls).toBe(1);
  });

  test("retries 429 once and succeeds", async () => {
    let calls = 0;
    const client = new JevClient({
      apiKey: "test-key",
      maxAttempts: 2,
      fetchImpl: mockJevFetch(() => {
        calls += 1;
        if (calls === 1) return { status: 429, json: { error: "rate limit" } };
        return {
          status: 200,
          json: {
            answers: { q: { choice: "yes", probabilities: { yes: 0.9, no: 0.1 } } },
            usage: { input_tokens: 100, output_tokens: 10 },
          },
        };
      }),
    });
    const res = await client.ask("state", {
      q: { type: "choice", criteria: { yes: "y", no: "n" }, instructions: "pick" },
    });
    expect(calls).toBe(2);
    expect((res.answers.q as { choice: string }).choice).toBe("yes");
    expect(client.stats.calls).toBe(1);
  });

  test("throws JevResponseError on missing probability key or out-of-range score", async () => {
    const badProb = new JevClient({
      apiKey: "test-key",
      fetchImpl: mockJevFetch(() => ({
        json: { answers: { q: { choice: "yes", probabilities: { yes: 0.9 } } }, usage: { input_tokens: 50, output_tokens: 5 } },
      })),
    });
    await expect(badProb.ask("s", {
      q: { type: "choice", criteria: { yes: "y", no: "n" }, instructions: "pick" },
    })).rejects.toThrow(JevResponseError);

    const badScore = new JevClient({
      apiKey: "test-key",
      fetchImpl: mockJevFetch(() => ({
        json: { answers: { s: { score: 9 } }, usage: { input_tokens: 50, output_tokens: 5 } },
      })),
    });
    await expect(badScore.ask("s", {
      s: { type: "score", criteria: ["0", "1", "2"], instructions: "rate" },
    })).rejects.toThrow(JevResponseError);
  });

  test("parseRobinJevMode rejects unknown values and resolveJevApiKey never reads rolly env when disabled", () => {
    expect(parseRobinJevMode("")).toBe("off");
    expect(parseRobinJevMode("gate")).toBe("gate");
    expect(parseRobinJevMode("full")).toBe("full");
    expect(() => parseRobinJevMode("turbo")).toThrow(/Invalid jev-mode/);
    const prev = process.env.TYPESAFE_API_KEY;
    delete process.env.TYPESAFE_API_KEY;
    try {
      expect(resolveJevApiKey({ inputKey: "", allowRollyEnv: false })).toBeUndefined();
      expect(resolveJevApiKey({ inputKey: "explicit", allowRollyEnv: false })).toBe("explicit");
    } finally {
      if (prev !== undefined) process.env.TYPESAFE_API_KEY = prev;
    }
  });
});

describe("Stage-0 fail-closed guarantees (packed pieces & >10KB diffs)", () => {
  test("packed multi-file piece bypasses Jev triage and forces 2-pass high-effort review", async () => {
    let calls = 0;
    const jev = new JevClient({
      apiKey: "k",
      fetchImpl: mockJevFetch(() => {
        calls += 1;
        return { json: {} };
      }),
    });
    const packedDiff = [
      "diff --git a/a.ts b/a.ts",
      "--- a/a.ts",
      "+++ b/a.ts",
      "@@ -1,1 +1,1 @@",
      "-const a = 1;",
      "+const a = 2;",
      "diff --git a/b.ts b/b.ts",
      "--- a/b.ts",
      "+++ b/b.ts",
      "@@ -1,1 +1,1 @@",
      "-const b = 1;",
      "+const b = 2;",
    ].join("\n");
    const decision = await triagePieceWithJev(jev, packedDiff);
    expect(calls).toBe(0);
    expect(decision.passes).toBe(2);
    expect(decision.effort).toBe("high");
  });

  test("single-file diff over 10KB is never skipped (floored to 1 pass)", async () => {
    const jev = new JevClient({
      apiKey: "k",
      fetchImpl: mockJevFetch(() => ({
        json: {
          answers: {
            change_class: {
              choice: "generated_or_cosmetic",
              probabilities: {
                generated_or_cosmetic: 0.95,
                unit_test_or_internal_docs: 0.02,
                compliance_or_ci_script: 0.01,
                behavioral_code: 0.02,
              },
            },
            risk: { score: 0.2 },
            adversarial_surface: { choice: "no", probabilities: { yes: 0.05, no: 0.95 } },
          },
          usage: { input_tokens: 200, output_tokens: 20 },
        },
      })),
    });
    const bigDiff = [
      "diff --git a/huge.generated.ts b/huge.generated.ts",
      "--- a/huge.generated.ts",
      "+++ b/huge.generated.ts",
      "@@ -1,1 +1,200 @@",
      "+" + "x".repeat(12_000),
    ].join("\n");
    const decision = await triagePieceWithJev(jev, bigDiff);
    expect(decision.passes).toBe(1);
    expect(decision.effort).toBe("low");
  });

  test("triage error fails closed to 2 passes high effort", async () => {
    const jev = new JevClient({
      apiKey: "k",
      maxAttempts: 1,
      fetchImpl: mockJevFetch(() => ({ throwErr: new Error("network down") })),
    });
    const diff = "diff --git a/src/app.ts b/src/app.ts\n--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1 +1 @@\n-a\n+b\n";
    const decision = await triagePieceWithJev(jev, diff);
    expect(decision.passes).toBe(2);
    expect(decision.effort).toBe("high");
  });
});

describe("runReviewCore Jev integration: effort routing, hybrid gate, priorRobinFindings, dedup", () => {
  const twoFileDiff = [
    "diff --git a/docs/README.md b/docs/README.md",
    "--- a/docs/README.md",
    "+++ b/docs/README.md",
    "@@ -1,1 +1,1 @@",
    "-old",
    "+new",
    "diff --git a/src/pay.ts b/src/pay.ts",
    "--- a/src/pay.ts",
    "+++ b/src/pay.ts",
    "@@ -1,1 +1,1 @@",
    "-charge(cents);",
    "+charge(dollars);",
  ].join("\n");

  const git = {
    getFileContent: async (_o: string, _r: string, p: string) => p === "src/pay.ts" ? "charge(dollars);\n" : "new\n",
    getTreePaths: async () => ["docs/README.md", "src/pay.ts"],
    searchPaths: async () => [],
  };

  test("skips 0-pass piece, passes effort=low on 1-pass piece, and auto-approves high-confidence finding without frontier gate call", async () => {
    const llmCalls: Array<{ effort?: string; isGate: boolean }> = [];
    const llm: ChatSeat = {
      chatCompletion: async (sys, _user, _json, effortOverride) => {
        const isGate = sys.includes("precision") || sys.includes("PRECISION");
        llmCalls.push({ effort: effortOverride, isGate });
        return {
          content: JSON.stringify({
            summary: "",
            high: [{ file: "src/pay.ts", line: 1, description: "Dollars passed where cents expected", recommendation: "Convert to cents" }],
            medium: [],
            low: [],
            suggestions: [],
          }),
        };
      },
    };
    const jev = new JevClient({
      apiKey: "k",
      fetchImpl: mockJevFetch(({ state, questions }) => {
        if ("change_class" in questions) {
          if (state.includes("docs/README.md")) {
            return {
              json: {
                answers: {
                  change_class: {
                    choice: "generated_or_cosmetic",
                    probabilities: { generated_or_cosmetic: 0.9, unit_test_or_internal_docs: 0.05, compliance_or_ci_script: 0.02, behavioral_code: 0.03 },
                  },
                  risk: { score: 0.3 },
                  adversarial_surface: { choice: "no", probabilities: { yes: 0.05, no: 0.95 } },
                },
                usage: { input_tokens: 100, output_tokens: 10 },
              },
            };
          }
          return {
            json: {
              answers: {
                change_class: {
                  choice: "behavioral_code",
                  probabilities: { generated_or_cosmetic: 0.01, unit_test_or_internal_docs: 0.01, compliance_or_ci_script: 0.01, behavioral_code: 0.97 },
                },
                risk: { score: 1.5 },
                adversarial_surface: { choice: "no", probabilities: { yes: 0.2, no: 0.8 } },
              },
              usage: { input_tokens: 120, output_tokens: 10 },
            },
          };
        }
        return {
          json: {
            answers: {
              contradicted_or_fixed: { choice: "valid_unfixed", probabilities: { valid_unfixed: 0.96, contradicted_or_fixed: 0.04 } },
              pr_introduced: { choice: "yes", probabilities: { yes: 0.95, no: 0.05 } },
              confidence_score: { score: 3.9 },
            },
            usage: { input_tokens: 150, output_tokens: 10 },
          },
        };
      }),
    });

    const result = await runReviewCore({
      git,
      owner: "suelio-arts",
      repo: "mix-mono",
      baseRef: "base",
      headRef: "head",
      reviewDiff: twoFileDiff,
      maxDiffSize: 50_000,
      pieceConcurrency: 4,
      reviewInstructions: "",
      jsonResponseMode: true,
      llm,
      jev: { client: jev, mode: "full" },
      loadPriorFindings: async () => "",
      timings: new ReviewTimings(),
    });

    expect(llmCalls).toEqual([{ effort: "low", isGate: false }]);
    expect(result.findings.high).toHaveLength(1);
    expect(result.jevSummary?.skippedPieces).toBe(1);
    expect(result.jevSummary?.singlePassPieces).toBe(1);
    expect(result.jevSummary?.gateApproved).toBe(1);
    expect(formatJevReceipt(result.jevSummary!)).toContain("Robin jev (full):");
  });

  test("sends BOTH auto-approved and escalated candidates through frontier gate when priorRobinFindings is non-empty and drops already_reported", async () => {
    let gateInputText = "";
    const llm: ChatSeat = {
      chatCompletion: async (_sys, user) => {
        if (user.includes("PRIOR ROBIN FINDINGS")) {
          gateInputText = user;
          return {
            content: JSON.stringify({
              approved: {
                c2: {
                  trigger: "charge called with negative dollars",
                  path: "src/pay.ts:1",
                  impact: "refunds instead of charging",
                  evidence: "charge(dollars) has no non-negative guard",
                },
              },
              rejected: {},
              already_reported: {
                c1: "Already reported in prior Robin review on src/pay.ts:1",
              },
            }),
          };
        }
        return {
          content: JSON.stringify({
            summary: "",
            high: [
              { file: "src/pay.ts", line: 1, description: "Dollars passed where cents expected", recommendation: "Convert to cents" },
              { file: "src/pay.ts", line: 1, description: "Negative amount not rejected", recommendation: "Validate positive" },
            ],
            medium: [],
            low: [],
            suggestions: [],
          }),
        };
      },
    };
    const jev = new JevClient({
      apiKey: "k",
      fetchImpl: mockJevFetch(({ state }) => {
        // First candidate -> auto-approve (>= 0.72), second candidate -> escalate (0.50)
        if (state.includes("Dollars passed")) {
          return {
            json: {
              answers: {
                contradicted_or_fixed: { choice: "valid_unfixed", probabilities: { valid_unfixed: 0.98, contradicted_or_fixed: 0.02 } },
                pr_introduced: { choice: "yes", probabilities: { yes: 0.98, no: 0.02 } },
                confidence_score: { score: 4.0 },
              },
              usage: { input_tokens: 150, output_tokens: 10 },
            },
          };
        }
        return {
          json: {
            answers: {
              contradicted_or_fixed: { choice: "valid_unfixed", probabilities: { valid_unfixed: 0.50, contradicted_or_fixed: 0.50 } },
              pr_introduced: { choice: "yes", probabilities: { yes: 0.50, no: 0.50 } },
              confidence_score: { score: 2.0 },
            },
            usage: { input_tokens: 150, output_tokens: 10 },
          },
        };
      }),
    });

    const result = await runReviewCore({
      git,
      owner: "suelio-arts",
      repo: "mix-mono",
      baseRef: "base",
      headRef: "head",
      reviewDiff: twoFileDiff,
      maxDiffSize: 50_000,
      pieceConcurrency: 4,
      reviewInstructions: "",
      jsonResponseMode: true,
      llm,
      jev: { client: jev, mode: "gate" },
      loadPriorFindings: async () => "Prior: src/pay.ts:1 dollars vs cents already reported",
      timings: new ReviewTimings(),
    });

    expect(gateInputText).toContain("Dollars passed where cents expected");
    expect(gateInputText).toContain("Negative amount not rejected");
    expect(result.findings.high).toHaveLength(1);
    expect(result.findings.high[0].description).toContain("Negative amount not rejected");
  });

  test("verifyCandidateWithJev escalates on missing fileDiff and deduplicateApprovedWithJev collapses paraphrases", async () => {
    const jev = new JevClient({
      apiKey: "k",
      fetchImpl: mockJevFetch(() => ({
        json: {
          answers: {
            same_root_cause: { choice: "same_root_cause", probabilities: { same_root_cause: 0.92, distinct_bugs: 0.08 } },
          },
          usage: { input_tokens: 90, output_tokens: 5 },
        },
      })),
    });
    const escalated = await verifyCandidateWithJev(jev, {
      file: "src/missing.ts",
      description: "bug",
      fileDiff: "",
      headFile: "",
    });
    expect(escalated.disposition).toBe("escalate");

    const dedup = await deduplicateApprovedWithJev(jev, [
      { id: "C1", severity: "medium", finding: { severity: "medium", category: "bug", file: "src/pay.ts", line: 1, description: "uses dollars instead of cents", recommendation: "fix" } },
      { id: "C2", severity: "high", finding: { severity: "high", category: "bug", file: "src/pay.ts", line: 1, description: "passes dollars where cents are expected", recommendation: "fix" } },
    ]);
    expect(dedup.dropped).toBe(1);
    expect(dedup.kept).toHaveLength(1);
    expect(dedup.kept[0].severity).toBe("high");
  });
});
