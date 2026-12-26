import { ROBIN_SIGNATURE, formatPriorFindings, summarizePriorRobinReviews } from "./github-reviewer";
import { appendOutcomeMarker, ZERO_COUNTS } from "./outcome";

describe("formatPriorFindings", () => {
  const comment = (id: number, reviewId: number, body: string) => ({
    id,
    path: "a.ts",
    line: id,
    body,
    pull_request_review_id: reviewId,
  });

  it("drops findings whose thread a human resolved", () => {
    // The ratchet: a finding the author explicitly rejected with evidence and
    // resolved was replayed into the final gate every round and re-kept, so no
    // amount of fixing could ever clear the verdict.
    const comments = [comment(1, 10, "real finding"), comment(2, 10, "rejected with evidence")];
    const out = formatPriorFindings(comments, new Set([10]), new Set([2]));
    expect(out).toContain("real finding");
    expect(out).not.toContain("rejected with evidence");
  });

  it("keeps unresolved findings so genuine regressions still carry forward", () => {
    const comments = [comment(1, 10, "still broken")];
    expect(formatPriorFindings(comments, new Set([10]), new Set())).toContain("still broken");
  });

  it("ignores comments from reviews that are not Robin's", () => {
    const comments = [comment(1, 10, "robin"), comment(2, 99, "someone else")];
    const out = formatPriorFindings(comments, new Set([10]), new Set());
    expect(out).toContain("robin");
    expect(out).not.toContain("someone else");
  });

  it("returns empty when every finding is resolved", () => {
    const comments = [comment(1, 10, "a"), comment(2, 10, "b")];
    expect(formatPriorFindings(comments, new Set([10]), new Set([1, 2]))).toBe("");
  });
});

describe("summarizePriorRobinReviews", () => {
  const head = "a".repeat(40);
  const completedReview = (id: number) => ({
    id,
    body: appendOutcomeMarker(`## ${ROBIN_SIGNATURE}\n\nSummary`, "reviewed", head, ZERO_COUNTS),
  });
  const incompleteReview = (id: number) => ({
    id,
    body: appendOutcomeMarker(`## ${ROBIN_SIGNATURE} — :x: Review Failed`, "incomplete", head, ZERO_COUNTS),
  });
  const skippedReview = (id: number) => ({
    id,
    body: appendOutcomeMarker(`## ${ROBIN_SIGNATURE}\n\nNothing to review`, "skipped", head, ZERO_COUNTS),
  });
  const comment = (id: number, reviewId: number, body: string) => ({
    id,
    path: "a.ts",
    line: id,
    body,
    pull_request_review_id: reviewId,
  });

  it("counts only completed Robin reviews and detects unresolved High showstoppers", () => {
    const reviews = [
      completedReview(10),
      incompleteReview(11),
      skippedReview(12),
      completedReview(13),
      {id: 99, body: "Human LGTM"},
    ];
    const comments = [
      comment(1, 10, "**Robin** — :rotating_light: HIGH · confidence: high\n\nData loss bug"),
      comment(2, 13, "**Robin** — :warning: MEDIUM\n\nMinor edge case"),
    ];

    const unresolved = summarizePriorRobinReviews(reviews, comments, new Set());
    expect(unresolved.priorRoundCount).toBe(2);
    expect(unresolved.hasUnresolvedShowstopper).toBe(true);
    expect(unresolved.findings).toContain("Data loss bug");

    const resolvedHigh = summarizePriorRobinReviews(reviews, comments, new Set([1]));
    expect(resolvedHigh.priorRoundCount).toBe(2);
    expect(resolvedHigh.hasUnresolvedShowstopper).toBe(false);
    expect(resolvedHigh.findings).not.toContain("Data loss bug");
    expect(resolvedHigh.findings).toContain("Minor edge case");
  });

  it("returns zero rounds and no showstopper when no Robin review exists", () => {
    expect(summarizePriorRobinReviews([{id: 1, body: "Human review"}], [], new Set())).toEqual({
      findings: "",
      priorRoundCount: 0,
      hasUnresolvedShowstopper: false,
    });
  });
});
