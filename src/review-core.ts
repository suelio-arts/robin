import * as core from "@actions/core";
import type { LLMClient, ReasoningEffort } from "./llm-client";
import { isCompletionLengthError } from "./llm-client";
import { SubscriptionLimitError } from "./subscription-limit";
import { type CouncilSeat, onCouncilSeat } from "./council";
import type { ChatSeat, PrimarySeat } from "./primary-seat";
import type { GitUtils } from "./git-utils";
import { ReviewFinding, ReviewParser, StructuredReview } from "./review-parser";
import { shouldRetryStructuredReview } from "./review-retry";
import { chunkDiffByFile, splitDiffIntoFiles, splitPieceDiff } from "./diff-filter";
import { annotateDiffWithLineNumbers } from "./diff-annotate";
import { MAX_REVIEW_ROUNDS, PRECISION_INSTRUCTIONS, getReviewPrompt, getRoundScopeInstructions } from "./prompts/review-prompts";
import { buildFileContext } from "./review-context";
import { buildPrecisionCandidates, mergeCouncilVerdicts, PrecisionCandidate, retainAllCandidates, selectApprovedCandidates } from "./precision-gate";
import { buildContractSearchEvidence, changedHeadPaths, extractChangedContractQueries, wrapContractSearchEvidence } from "./contract-discovery";
import { ReviewBudget, runDiscovery } from "./discovery";
import { executeEvidenceRequests } from "./evidence-loop";
import { type CallSpan, ReviewTimings } from "./review-timing";
import type { JevClient } from "./jev-client";
import {
  deduplicateApprovedWithJev,
  type RobinJevMode,
  triagePieceWithJev,
  verifyCandidateWithJev,
} from "./jev-triage";

/** Eight pieces keep both seats busy without the local startup/memory cost of 12–16.
 * See the measured concurrency sweep in the phase-1 speed handoff (2026-11-14).
 */
export const PIECE_CONCURRENCY = 8;

/** Bound recursive overflow splitting so an indivisible prompt cannot loop forever. */
export const MAX_OVERFLOW_SPLIT_DEPTH = 6;

function mergeStructuredReviews(reviews: StructuredReview[], fallbackSummary?: string): StructuredReview {
  const candidates = buildPrecisionCandidates(reviews);
  const summaries = reviews.map(({summary}) => summary).filter((value) => value && value.trim());
  const merged: StructuredReview = {
    summary: summaries.length > 0 ? summaries.join("\n") : (fallbackSummary ?? ""),
    high: [],
    medium: [],
    low: [],
    suggestions: [],
    rawResponse: reviews.map(({rawResponse}) => rawResponse).filter(Boolean).join("\n"),
  };
  for (const {severity, finding} of candidates) merged[severity].push(finding);
  return merged;
}

export interface ReviewJevOptions {
  client: JevClient;
  mode: Exclude<RobinJevMode, "off">;
}

export interface ReviewJevSummary {
  mode: Exclude<RobinJevMode, "off">;
  calls: number;
  inputTokens: number;
  usd: number;
  skippedPieces: number;
  singlePassPieces: number;
  fullPieces: number;
  gateApproved: number;
  gateRejected: number;
  gateEscalated: number;
  dedupDropped: number;
}

export function formatJevReceipt(summary: ReviewJevSummary): string {
  const triagePart = summary.mode === "full"
    ? ` · triage 0/1/2-pass=${summary.skippedPieces}/${summary.singlePassPieces}/${summary.fullPieces}`
    : "";
  return `Robin jev (${summary.mode}): ${summary.calls} calls ($${summary.usd.toFixed(5)})${triagePart}`
    + ` · gate approved ${summary.gateApproved}, rejected ${summary.gateRejected}, escalated ${summary.gateEscalated}`
    + (summary.dedupDropped > 0 ? ` · dedup -${summary.dedupDropped}` : "");
}

export interface ReviewCoreInput {
  git: Pick<GitUtils, "getFileContent" | "getTreePaths" | "searchPaths">;
  owner: string;
  repo: string;
  baseRef: string;
  headRef: string;
  reviewDiff: string;
  maxDiffSize: number;
  pieceConcurrency: number;
  reviewInstructions: string;
  jsonResponseMode: boolean;
  llm: ChatSeat;
  council?: CouncilSeat;
  jev?: ReviewJevOptions;
  loadPriorFindings: () => Promise<string>;
  reviewRound?: number;
  hasUnresolvedShowstopper?: boolean;
  lastReviewedSha?: string;
  incrementalDiff?: string;
  incrementalDiffNote?: string;
  timings: ReviewTimings;
}

export interface ReviewCoreResult {
  findings: StructuredReview;
  pieces: number;
  evidenceRequests: number;
  usedFollowups: number;
  jevSummary?: ReviewJevSummary;
  capped?: boolean;
}

/**
 * Runs `run` over `items` with at most `limit` in flight, starting the next item
 * as soon as one finishes. Results keep input order; the first rejection rejects.
 */
export async function mapPool<T, R>(items: T[], limit: number, run: (item: T, index: number) => Promise<R>): Promise<R[]> {
  if (!Number.isInteger(limit) || limit < 1) throw new Error("Piece concurrency must be a positive integer");
  const results: R[] = new Array(items.length);
  let failed = false;
  let next = 0;
  const worker = async () => {
    while (!failed && next < items.length) {
      const index = next++;
      try {
        results[index] = await run(items[index], index);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  };
  await Promise.all(Array.from({length: Math.min(limit, items.length)}, worker));
  return results;
}

export const MAX_REVIEW_PIECES = 64;

export function reviewPieces(reviewDiff: string, maxDiffSize: number): string[] {
  const perFile = splitDiffIntoFiles(reviewDiff).flatMap(({ content }) => chunkDiffByFile(content, maxDiffSize));
  if (perFile.length <= MAX_REVIEW_PIECES) return perFile;
  for (let budget = Math.max(maxDiffSize, Math.ceil(reviewDiff.length / MAX_REVIEW_PIECES)); ; budget = Math.ceil(budget * 1.25)) {
    const packed = chunkDiffByFile(reviewDiff, budget);
    if (packed.length <= MAX_REVIEW_PIECES) return packed;
  }
}

/** Discovery on every piece, then one precision gate over all candidates. Posts nothing. */
export async function runReviewCore(input: ReviewCoreInput): Promise<ReviewCoreResult> {
  const {git, owner, repo, baseRef, headRef, reviewDiff, reviewInstructions, jsonResponseMode, llm, council, jev, timings} = input;
  const reviewRound = input.reviewRound ?? 1;
  const hasUnresolvedShowstopper = input.hasUnresolvedShowstopper ?? false;
  const incrementalSection = reviewRound >= 2
    ? formatIncrementalSection(input.lastReviewedSha, headRef, input.incrementalDiff, input.incrementalDiffNote)
    : "";
  if (reviewRound > MAX_REVIEW_ROUNDS && !hasUnresolvedShowstopper) {
    core.info(`Round cap reached (round ${reviewRound} > ${MAX_REVIEW_ROUNDS}) with no unresolved showstoppers; skipping LLM discovery.`);
    return {
      findings: {
        summary: `Robin reached the ${MAX_REVIEW_ROUNDS}-round review cap (round ${reviewRound}) with no unresolved showstoppers.`,
        high: [],
        medium: [],
        low: [],
        suggestions: [],
        rawResponse: "",
      },
      pieces: 0,
      evidenceRequests: 0,
      usedFollowups: 0,
      capped: true,
    };
  }
  const pieces = reviewPieces(reviewDiff, input.maxDiffSize);
  const reviewedPaths = changedHeadPaths(reviewDiff);
  const reviewBudget = new ReviewBudget(Math.min(4, Math.max(1, Math.ceil(pieces.length / 2))), Date.now() + 205_000);
  const jevStartStats = jev ? {...jev.client.stats} : undefined;
  const jevCounts = {skippedPieces: 0, singlePassPieces: 0, fullPieces: 0, gateApproved: 0, gateRejected: 0, gateEscalated: 0, dedupDropped: 0};
  const emptyReview: StructuredReview = {summary: "", high: [], medium: [], low: [], suggestions: [], rawResponse: ""};
  const preloadedPrior = reviewRound >= 2
    ? await timings.time("prior-findings", input.loadPriorFindings)
    : undefined;
  const reviewOnePiece = async (
    piece: string,
    number: number,
    depth: number
  ): Promise<{review: StructuredReview; evidenceRequests: number; followedUp: boolean}> => {
    try {
      if (jev?.mode === "full") {
        const triage = await timings.time("jev-triage", () => triagePieceWithJev(jev.client, piece, "balanced"), number);
        core.info(
          `Chunk ${number}/${pieces.length} jev-triage -> ${triage.passes} pass(es) [${triage.changeClass}, risk=${triage.risk.toFixed(2)}, pAdv=${triage.pAdversarial.toFixed(2)}${triage.reason ? `, ${triage.reason}` : ""}]`
        );
        if (triage.passes === 0) {
          jevCounts.skippedPieces += 1;
          core.info(timings.pieceLine(number, pieces.length));
          return {review: emptyReview, evidenceRequests: 0, followedUp: false};
        }
        if (triage.passes === 1) {
          const context = await timings.time("context", () => buildFileContext(git, owner, repo, piece, baseRef, headRef), number);
          const review = await timings.time("discovery", () => discoverSinglePass(
            llm, piece, context, reviewInstructions, jsonResponseMode, triage.effort === "low" ? "low" : undefined,
            reviewRound, hasUnresolvedShowstopper, preloadedPrior, incrementalSection
          ), number);
          jevCounts.singlePassPieces += 1;
          core.info(timings.pieceLine(number, pieces.length));
          return {review, evidenceRequests: 0, followedUp: false};
        }
      }
      core.info(`Reviewing chunk ${number}/${pieces.length}...`);
      const context = await timings.time("context", () => buildFileContext(git, owner, repo, piece, baseRef, headRef), number);
      const result = await discoverPiece(llm, piece, context, reviewInstructions, jsonResponseMode,
        (requests) => timings.time("evidence", () => executeEvidenceRequests(git, owner, repo, headRef, requests), number),
        reviewBudget, timings, number, council, reviewRound, hasUnresolvedShowstopper, preloadedPrior, incrementalSection);
      if (jev?.mode === "full") jevCounts.fullPieces += 1;
      core.info(timings.pieceLine(number, pieces.length));
      return result;
    } catch (error) {
      if (isCompletionLengthError(error) && depth < MAX_OVERFLOW_SPLIT_DEPTH) {
        const split = splitPieceDiff(piece);
        if (split) {
          core.warning(
            `Chunk ${number}/${pieces.length} hit the completion token limit; splitting it into two halves (split depth ${depth + 1}/${MAX_OVERFLOW_SPLIT_DEPTH}).`
          );
          const [left, right] = await Promise.all([
            reviewOnePiece(split[0], number, depth + 1),
            reviewOnePiece(split[1], number, depth + 1),
          ]);
          return {
            review: mergeStructuredReviews([left.review, right.review]),
            evidenceRequests: left.evidenceRequests + right.evidenceRequests,
            followedUp: left.followedUp || right.followedUp,
          };
        }
      }
      throw error;
    }
  };
  // On round 1, prior findings and contract evidence need no piece results, so they load while pieces run.
  const [reviews, loadedPrior, contractEvidence] = await Promise.all([
    mapPool(pieces, input.pieceConcurrency, async (piece, index) =>
      reviewOnePiece(piece, index + 1, 0)),
    preloadedPrior !== undefined ? Promise.resolve(preloadedPrior) : timings.time("prior-findings", input.loadPriorFindings),
    timings.time("contract-evidence", () => buildContractSearchEvidence(
      git, owner, repo, headRef, extractChangedContractQueries(reviewDiff), reviewedPaths,
      {counterevidence: true, reviewedPaths}
    )),
  ]);
  const priorRobinFindings = loadedPrior;
  const candidateReviews = reviews.map(({review}) => review);
  const evidenceRequests = reviews.reduce((total, review) => total + review.evidenceRequests, 0);
  const findings = await timings.time("final-gate", () => runFinalGate({
    llm, reviews: candidateReviews, diff: reviewDiff, contractEvidence, priorRobinFindings, reviewInstructions,
    git, owner, repo, headRef, council, jev, jevCounts, reviewRound, hasUnresolvedShowstopper, incrementalSection,
  }));
  const jevSummary: ReviewJevSummary | undefined = jev && jevStartStats ? {
    mode: jev.mode,
    calls: jev.client.stats.calls - jevStartStats.calls,
    inputTokens: jev.client.stats.inputTokens - jevStartStats.inputTokens,
    usd: jev.client.stats.usd - jevStartStats.usd,
    ...jevCounts,
  } : undefined;
  return {findings, pieces: pieces.length, evidenceRequests, usedFollowups: reviewBudget.usedFollowups, jevSummary};
}

async function runReview(
  llm: ChatSeat,
  diff: string,
  reviewInstructions: string,
  jsonResponseMode: boolean,
  context = "",
  focusInstructions = "",
  effortOverride?: ReasoningEffort,
  reviewRound = 1,
  hasUnresolvedShowstopper = false,
  priorRobinFindings = "",
  incrementalSection = ""
) {
  const systemPrompt = getReviewPrompt(reviewInstructions, reviewRound, hasUnresolvedShowstopper);
  const userContent = [
    buildReviewInput(diff, context),
    reviewRound >= 2 && incrementalSection,
    reviewRound >= 2 && priorRobinFindings.trim() && `PRIOR ROBIN FINDINGS (recheck only these and changed lines):\n${priorRobinFindings}`,
    focusInstructions && `REVIEW FOCUS:\n${focusInstructions}`,
  ].filter(Boolean).join("\n\n");
  core.info("Getting full code review...");
  return await llm.chatCompletion(systemPrompt, userContent, jsonResponseMode, effortOverride);
}

async function discoverSinglePass(
  llm: ChatSeat,
  diff: string,
  context: string,
  reviewInstructions: string,
  jsonResponseMode: boolean,
  effortOverride?: ReasoningEffort,
  reviewRound = 1,
  hasUnresolvedShowstopper = false,
  priorRobinFindings = "",
  incrementalSection = ""
): Promise<StructuredReview> {
  const focus = "Look for concrete bugs, broken contracts, regressions, and security or data-loss issues introduced by this diff.";
  const response = await runReview(
    llm, diff, reviewInstructions, jsonResponseMode, context, focus, effortOverride,
    reviewRound, hasUnresolvedShowstopper, priorRobinFindings, incrementalSection
  );
  const parsed = ReviewParser.parseDetailed(response.content);
  if (!shouldRetryStructuredReview(parsed.findings, parsed.usedJson)) return parsed.findings;
  return ReviewParser.parse((await runReview(
    llm, diff, reviewInstructions, true, context, `${focus}\n\nReturn ONLY a single valid JSON object.`, effortOverride,
    reviewRound, hasUnresolvedShowstopper, priorRobinFindings, incrementalSection
  )).content);
}

async function discoverPiece(
  llm: ChatSeat,
  diff: string,
  context: string,
  reviewInstructions: string,
  jsonResponseMode: boolean,
  loadEvidence: Parameters<typeof runDiscovery>[1],
  budget: ReviewBudget,
  timings: ReviewTimings,
  piece: number,
  council?: CouncilSeat,
  reviewRound = 1,
  hasUnresolvedShowstopper = false,
  priorRobinFindings = "",
  incrementalSection = ""
): Promise<{review: StructuredReview; evidenceRequests: number; followedUp: boolean}> {
  const completeWith = (seat: ChatSeat) => async (instructions: string) => {
    const response = await runReview(
      seat, diff, reviewInstructions, jsonResponseMode, context, instructions, undefined,
      reviewRound, hasUnresolvedShowstopper, priorRobinFindings, incrementalSection
    );
    const parsed = ReviewParser.parseDetailed(response.content);
    if (!shouldRetryStructuredReview(parsed.findings, parsed.usedJson)) return parsed.findings;
    return ReviewParser.parse((await runReview(
      seat, diff, reviewInstructions, true, context, `${instructions}\n\nReturn ONLY a single valid JSON object.`, undefined,
      reviewRound, hasUnresolvedShowstopper, priorRobinFindings, incrementalSection
    )).content);
  };
  const complete = completeWith(llm);
  // A lost council seat must not cost the pass: the primary seat runs it instead.
  const councilComplete = council && (async (instructions: string) => {
    try {
      return await onCouncilSeat(council, (seat) => completeWith(seat)(instructions));
    } catch (error) {
      if (error instanceof SubscriptionLimitError) throw error;
      council.discoveryFallbacks += 1;
      core.warning(`Council seat ${council.model} failed discovery; primary seat ran the pass: ${error}`);
      return complete(instructions);
    }
  });
  return runDiscovery(complete, loadEvidence, budget, councilComplete, (stage, run) => timings.time(stage, run, piece));
}

async function runFinalGate(input: {
  llm: ChatSeat;
  reviews: StructuredReview[];
  diff: string;
  contractEvidence: string;
  priorRobinFindings: string;
  reviewInstructions: string;
  git: Pick<GitUtils, "getFileContent">;
  owner: string;
  repo: string;
  headRef: string;
  council?: CouncilSeat;
  jev?: ReviewJevOptions;
  jevCounts: {gateApproved: number; gateRejected: number; gateEscalated: number; dedupDropped: number};
  reviewRound: number;
  hasUnresolvedShowstopper: boolean;
  incrementalSection: string;
}): Promise<StructuredReview> {
  const {llm, reviews, diff, contractEvidence, priorRobinFindings, reviewInstructions, git, owner, repo, headRef, council, jev, jevCounts, reviewRound, hasUnresolvedShowstopper, incrementalSection} = input;
  const allCandidates = buildPrecisionCandidates(reviews);
  const candidates = filterCandidatesForRound(allCandidates, reviewRound);
  core.info(`Precision gate: ${candidates.length} candidates${candidates.length !== allCandidates.length ? ` (filtered from ${allCandidates.length} for round ${reviewRound})` : ""}`);
  const summary = "";
  if (candidates.length === 0) {
    if (council) council.gateVoted = true;
    return {summary, high: [], medium: [], low: [], suggestions: [], rawResponse: ""};
  }

  let autoApproved: PrecisionCandidate[] = [];
  let frontierCandidates: PrecisionCandidate[] = candidates;
  const hasPriorFindings = priorRobinFindings.trim().length > 0;

  if (jev) {
    const fileDiffMap = new Map<string, string>();
    for (const file of splitDiffIntoFiles(diff)) {
      fileDiffMap.set(file.path, file.content);
    }
    const headCache = new Map<string, string>();
    const loadHead = async (path: string): Promise<string> => {
      if (!path) return "";
      if (headCache.has(path)) return headCache.get(path) || "";
      const content = await git.getFileContent(owner, repo, path, headRef).catch(() => "");
      headCache.set(path, content);
      return content;
    };

    const verdicts = await mapPool(candidates, PIECE_CONCURRENCY, async (cand) => {
      const cFile = cand.finding.file || "";
      const fileDiff = fileDiffMap.get(cFile) || "";
      const headFile = await loadHead(cFile);
      const verdict = await verifyCandidateWithJev(jev.client, {
        file: cFile,
        description: cand.finding.description,
        severity: cand.severity,
        fileDiff,
        headFile,
        contractEvidence,
      });
      return {cand, verdict};
    });

    const escalated: PrecisionCandidate[] = [];
    for (const {cand, verdict} of verdicts) {
      if (verdict.disposition === "reject") {
        jevCounts.gateRejected += 1;
      } else if (verdict.disposition === "approve") {
        jevCounts.gateApproved += 1;
        autoApproved.push(cand);
      } else {
        jevCounts.gateEscalated += 1;
        escalated.push(cand);
      }
    }
    frontierCandidates = escalated;

    if (frontierCandidates.length === 0 && autoApproved.length === 0) {
      if (council) council.gateVoted = true;
      return {summary, high: [], medium: [], low: [], suggestions: [], rawResponse: ""};
    }

    // When priorRobinFindings exist (/robin re-review), frontier gate MUST still run to deduplicate against prior comments.
    if (frontierCandidates.length === 0 && !hasPriorFindings) {
      const deduped = await deduplicateApprovedWithJev(jev.client, autoApproved);
      jevCounts.dedupDropped += deduped.dropped;
      const merged: StructuredReview = {summary, high: [], medium: [], low: [], suggestions: [], rawResponse: ""};
      for (const c of deduped.kept) merged[c.severity].push(c.finding);
      if (council) council.gateVoted = true;
      deduplicateFindings(merged);
      return merged;
    }
  }

  let frontierReview: StructuredReview = {summary, high: [], medium: [], low: [], suggestions: [], rawResponse: ""};
  if (frontierCandidates.length > 0 || hasPriorFindings) {
    // When prior findings exist, every non-rejected candidate goes through the frontier gate so already_reported works.
    const gateCandidates = hasPriorFindings ? [...frontierCandidates, ...autoApproved] : frontierCandidates;
    if (hasPriorFindings) autoApproved = [];
    const roundScope = getRoundScopeInstructions(reviewRound, hasUnresolvedShowstopper);
    const precisionPrompt = [reviewInstructions, PRECISION_INSTRUCTIONS, roundScope].filter(Boolean).join("\n\n");
    const buildPrecisionInput = (cands: PrecisionCandidate[]) => [
      "CANDIDATES:",
      JSON.stringify(cands),
      contractEvidence && `EXACT-HEAD REPOSITORY EVIDENCE:\n${wrapContractSearchEvidence(contractEvidence)}`,
      priorRobinFindings && `PRIOR ROBIN FINDINGS (keep only if still present):\n${priorRobinFindings}`,
      incrementalSection,
      `CANDIDATE DIFF EVIDENCE:\n${buildCandidateDiffEvidence(diff, cands.map(({finding}) => finding))}`,
    ].filter(Boolean).join("\n\n");
    const precisionInput = buildPrecisionInput(gateCandidates);
    const runFrontierGate = async (cands: PrecisionCandidate[], depth = 0): Promise<StructuredReview> => {
      const inputText = depth === 0 ? precisionInput : buildPrecisionInput(cands);
      try {
        let verdict = await llm.chatCompletion(precisionPrompt, inputText, true);
        try {
          return selectApprovedCandidates(cands, verdict.content, summary);
        } catch {
          try {
            verdict = await llm.chatCompletion(
              `${precisionPrompt}\n\nYour prior response was invalid. Return only the required JSON object.`, inputText, true
            );
            return selectApprovedCandidates(cands, verdict.content, summary);
          } catch (error) {
            if (error instanceof SubscriptionLimitError) throw error;
            if (isCompletionLengthError(error)) throw error;
            core.warning(`Precision gate failed twice; retaining every candidate: ${error}`);
            return retainAllCandidates(cands, summary, verdict.content);
          }
        }
      } catch (error) {
        if (isCompletionLengthError(error) && cands.length > 1 && depth < MAX_OVERFLOW_SPLIT_DEPTH) {
          const mid = Math.ceil(cands.length / 2);
          const left = cands.slice(0, mid);
          const right = cands.slice(mid);
          core.warning(
            `Precision gate hit the completion token limit with ${cands.length} candidates; splitting into ${left.length} and ${right.length}.`
          );
          const [leftReview, rightReview] = await Promise.all([
            runFrontierGate(left, depth + 1),
            runFrontierGate(right, depth + 1),
          ]);
          return mergeStructuredReviews([leftReview, rightReview], summary);
        }
        throw error;
      }
    };
    const councilVote = council && (async () => {
      try {
        const vote = await onCouncilSeat(council, (seat) => seat.chatCompletion(precisionPrompt, precisionInput, true));
        return selectApprovedCandidates(gateCandidates, vote.content, summary);
      } catch (error) {
        if (error instanceof SubscriptionLimitError) throw error;
        core.warning(`Council seat ${council.model} could not vote: ${error}`);
        return undefined;
      }
    })();
    const [gateReview, vote] = await Promise.all([
      runFrontierGate(gateCandidates), councilVote,
    ]);
    frontierReview = gateReview;
    if (council && vote) {
      const merged = mergeCouncilVerdicts(frontierReview, vote);
      frontierReview = merged.review;
      council.splitVerdicts = merged.splitVerdicts;
      council.gateVoted = true;
    }
  }

  // Merge Jev auto-approved findings with frontier-approved findings and deduplicate
  const combinedCandidates: PrecisionCandidate[] = [
    ...autoApproved,
    ...buildPrecisionCandidates([frontierReview]),
  ];
  let precise: StructuredReview;
  if (jev && combinedCandidates.length > 1) {
    const deduped = await deduplicateApprovedWithJev(jev.client, combinedCandidates);
    jevCounts.dedupDropped += deduped.dropped;
    precise = {summary, high: [], medium: [], low: [], suggestions: [], rawResponse: frontierReview.rawResponse};
    for (const c of deduped.kept) precise[c.severity].push(c.finding);
  } else {
    precise = {summary, high: [], medium: [], low: [], suggestions: [], rawResponse: frontierReview.rawResponse};
    for (const c of combinedCandidates) precise[c.severity].push(c.finding);
  }

  enforceRoundSeverityScope(precise, reviewRound);
  deduplicateFindings(precise);
  return precise;
}

function formatIncrementalSection(
  lastReviewedSha: string | undefined,
  headRef: string,
  incrementalDiff: string | undefined,
  incrementalDiffNote: string | undefined
): string {
  const range = lastReviewedSha ? `${lastReviewedSha.slice(0, 7)}..${headRef.slice(0, 7)}` : "previous review..head";
  if (incrementalDiff && incrementalDiff.trim()) {
    const annotated = annotateDiffWithLineNumbers(incrementalDiff);
    return [
      `CHANGES SINCE PREVIOUS ROBIN REVIEW (${range} — focus recheck on these changes and prior findings):`,
      "```diff",
      annotated,
      "```",
    ].join("\n");
  }
  if (incrementalDiffNote && incrementalDiffNote.trim()) {
    return `CHANGES SINCE PREVIOUS ROBIN REVIEW (${range}):\n${incrementalDiffNote.trim()}`;
  }
  return "";
}

function filterCandidatesForRound(candidates: PrecisionCandidate[], reviewRound: number): PrecisionCandidate[] {
  if (reviewRound >= 3) return candidates.filter(({severity}) => severity === "high");
  if (reviewRound === 2) return candidates.filter(({severity}) => severity === "high" || severity === "medium");
  return candidates;
}

function enforceRoundSeverityScope(review: StructuredReview, reviewRound: number): void {
  if (reviewRound >= 2) {
    review.low = [];
    review.suggestions = [];
  }
  if (reviewRound >= 3) {
    review.medium = [];
  }
}

function buildCandidateDiffEvidence(diff: string, findings: ReviewFinding[]): string {
  if (diff.length <= 120000) return diff;
  const paths = new Set(findings.map(({file}) => file).filter((path): path is string => Boolean(path)));
  const chunks = splitDiffIntoFiles(diff)
    .filter(({path}) => paths.has(path))
    .map(({content}) => content.length > 20000 ? `${content.slice(0, 20000)}\n[... truncated ...]` : content);
  return chunks.join("\n").slice(0, 120000);
}

function deduplicateFindings(review: StructuredReview): void {
  const seen = new Set<string>();
  for (const severity of ["high", "medium", "low", "suggestions"] as const) {
    review[severity] = review[severity].filter((finding: ReviewFinding) => {
      const key = `${finding.file || ""}:${finding.line || 0}:${finding.description.toLowerCase().replace(/[^a-z0-9]+/g, " ").split(" ").slice(0, 12).join(" ")}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }
}

function buildReviewInput(diff: string, context = ""): string {
  const annotated = annotateDiffWithLineNumbers(diff);
  const input = [
    "Review the following code diff and return only the strict JSON object described in the system prompt.",
    "Each line is prefixed with its line number in the NEW file (blank for removed lines and headers).",
    "For any line-specific finding, copy that exact number into the `line` field. Do not guess or recount.",
    "---",
    "CODE DIFF:",
    "```diff",
    annotated,
    "```",
  ];
  if (context) {
    input.push(
      "UNCHANGED BASE/HEAD FILE CONTEXT (evidence only; anchor comments to changed lines):",
      "```",
      context,
      "```"
    );
  }
  return input.join("\n");
}

/** Every seat that took calls, including any primary or council seat replaced by its fallback. */
export function seatCalls(
  llm: Pick<LLMClient, "calls"> | PrimarySeat,
  model: string,
  council?: CouncilSeat
): Array<{model: string; calls: CallSpan[]}> {
  const primarySeats = "llm" in llm
    ? [
        ...llm.replaced.map((seat) => ({model: seat.model, calls: seat.llm.calls})),
        {model: llm.model, calls: llm.llm.calls},
      ]
    : [{model, calls: llm.calls}];
  return [
    ...primarySeats,
    ...(council?.substitutedFor ? [{model: council.substitutedFor.model, calls: council.substitutedFor.llm.calls}] : []),
    ...(council ? [{model: council.model, calls: council.llm.calls}] : []),
  ];
}
