import * as core from "@actions/core";
import { GitHubReviewer, PostedReview } from "./github-reviewer";
import { validateExpectedHeadSha } from "./events";
import { OutcomeCounts, ReviewOutcome, ZERO_COUNTS } from "./outcome";

/**
 * Terminal-outcome orchestration, extracted from `src/main.ts` because that
 * module calls `run()` at import time and cannot be unit tested. Everything
 * here is about the receipt a consumer reads: which head was covered, whether
 * anything was posted, and what the action outputs say.
 */

/** A pull request that has been fetched AND confirmed to still be at the expected head. */
export interface ReviewTarget {
  owner: string;
  repo: string;
  pullNumber: number;
  headSha: string;
  baseSha: string;
}

export type TerminalOutcome = ReviewOutcome | "stale-head";

export interface TerminalReceipt {
  outcome: TerminalOutcome;
  head: string;
  reviewId?: number;
  reviewUrl?: string;
  counts?: OutcomeCounts | null;
}

/**
 * Emit the action outputs for a terminal path.
 *
 * Every field is always written, empty when unknown, so a consumer reading
 * `GITHUB_OUTPUT` never has to distinguish "absent" from "zero". Counts are
 * left empty rather than zeroed when they are unknown — a zero would read as
 * "clean".
 */
export function setTerminalOutputs(receipt: TerminalReceipt): void {
  core.setOutput("outcome", receipt.outcome);
  core.setOutput("head", receipt.head);
  core.setOutput("review-id", receipt.reviewId === undefined ? "" : String(receipt.reviewId));
  core.setOutput("review-url", receipt.reviewUrl || "");
  const counts = receipt.counts;
  core.setOutput("high", counts ? String(counts.high) : "");
  core.setOutput("medium", counts ? String(counts.medium) : "");
  core.setOutput("low", counts ? String(counts.low) : "");
  core.setOutput("suggestions", counts ? String(counts.suggestions) : "");
}

export function setPostedOutputs(
  outcome: ReviewOutcome,
  headSha: string,
  posted: PostedReview
): void {
  setTerminalOutputs({
    outcome,
    head: headSha,
    reviewId: posted.id,
    reviewUrl: posted.url,
    counts: posted.counts,
  });
}

/**
 * Fetch the pull request and refuse to hand back anything postable when the
 * head has advanced.
 *
 * The caller only learns the pull number through the returned target, so a
 * stale head structurally cannot reach any posting path — the documented
 * "fails before posting anything" is enforced by the shape of this function,
 * not by remembering to check a flag before each write.
 */
export async function resolveReviewTarget(
  octokit: any,
  owner: string,
  repo: string,
  prNumber: number,
  expectedHeadSha: string
): Promise<ReviewTarget> {
  const { data: pullRequest } = await octokit.rest.pulls.get({
    owner,
    repo,
    pull_number: prNumber,
  });

  const headSha = pullRequest.head.sha;

  try {
    validateExpectedHeadSha(expectedHeadSha, headSha);
  } catch (error) {
    // `stale-head` means one specific thing: the caller named a real commit and
    // the PR has moved past it. A malformed `expected-head-sha` is a
    // configuration error — reporting it as stale-head would send the consumer
    // hunting for a newer head that was never the problem. Either way the
    // validator's error propagates and nothing is posted.
    if (/^[0-9a-f]{40}$/.test(expectedHeadSha) && expectedHeadSha !== headSha) {
      setTerminalOutputs({outcome: "stale-head", head: headSha});
    }
    throw error;
  }

  return {
    owner,
    repo,
    pullNumber: prNumber,
    headSha,
    baseSha: pullRequest.base.sha,
  };
}

export interface ReviewFailure {
  octokit: any;
  /** Undefined when no pull request was resolved and validated — then nothing is posted. */
  target: ReviewTarget | undefined;
  message: string;
  command: "review" | "summary";
}

async function writeFailureSummary(
  target: ReviewTarget | undefined,
  message: string,
  reviewUrl?: string
): Promise<void> {
  if (!process.env.GITHUB_STEP_SUMMARY) return;
  try {
    const lines = [
      target ? `**PR:** #${target.pullNumber} (\`${target.headSha.slice(0, 7)}\`)` : undefined,
      reviewUrl ? `**Review:** ${reviewUrl}` : undefined,
      "",
      "**Cause:**",
      "```text",
      message,
      "```",
      "",
      "Comment `/robin` on the PR to retry.",
    ].filter((line): line is string => line !== undefined);
    await core.summary
      .addHeading("Robin Review Failed", 2)
      .addRaw(lines.join("\n") + "\n")
      .write();
  } catch (error) {
    core.warning(`Could not write GitHub Actions failure summary: ${error}`);
  }
}

/** Post the head-bound incomplete receipt, write the job summary, then fail the job. */
export async function handleReviewFailure(failure: ReviewFailure): Promise<PostedReview | undefined> {
  const {octokit, target, message, command} = failure;
  let posted: PostedReview | undefined;

  if (octokit && target && command === "review") {
    try {
      posted = await new GitHubReviewer(octokit).postFailureReview(
        target.owner,
        target.repo,
        target.pullNumber,
        message,
        target.headSha
      );
      setPostedOutputs("incomplete", target.headSha, posted);
    } catch (reviewError) {
      await writeFailureSummary(target, message);
      core.setFailed(`Could not post incomplete review: ${reviewError}`);
      setTerminalOutputs({outcome: "incomplete", head: target.headSha, counts: ZERO_COUNTS});
      return undefined;
    }
  }

  await writeFailureSummary(target, message, posted?.url);
  core.setFailed(message);
  return posted;
}

/**
 * Post the head-bound receipt for a head with nothing reviewable, and emit the
 * outputs. Best-effort: a failed receipt must not turn a skip into a failure,
 * but the outputs still name the skipped head.
 */
export async function postSkippedReceipt(
  octokit: any,
  target: ReviewTarget,
  reason: string
): Promise<void> {
  try {
    const posted = await new GitHubReviewer(octokit).postSkippedReview(
      target.owner,
      target.repo,
      target.pullNumber,
      target.headSha,
      reason
    );
    setPostedOutputs("skipped", target.headSha, posted);
  } catch (error) {
    core.warning(`Could not post skipped receipt: ${error}`);
    setTerminalOutputs({outcome: "skipped", head: target.headSha, counts: ZERO_COUNTS});
  }
}
