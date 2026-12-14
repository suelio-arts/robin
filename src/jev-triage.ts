/**
 * Chained Jev Stage-0 File Triage, Hybrid Precision Gate, and Semantic Dedup for Robin.
 *
 * Fail-closed guarantees:
 * - Multi-file packed pieces (>64-file PRs) skip triage and always run full 2-pass high-effort review.
 * - Single-file diffs > 10KB are never skipped (minimum 1 pass) so hunks past 10KB are never missed.
 * - `.github/**` governance/CI files are never skipped.
 * - Any transient Jev error during triage fails closed to 2 passes (high effort);
 *   any transient Jev error during precision gate fails closed to `escalate` (frontier gate).
 */
import * as core from "@actions/core";
import { splitDiffIntoFiles } from "./diff-filter";
import { JevChoiceAnswer, JevClient, JevScoreAnswer, JevUsage } from "./jev-client";
import { PrecisionCandidate } from "./precision-gate";

export const ROBIN_JEV_MODES = ["off", "gate", "full"] as const;
export type RobinJevMode = (typeof ROBIN_JEV_MODES)[number];

export function parseRobinJevMode(raw: string): RobinJevMode {
  const value = (raw || "off").trim().toLowerCase();
  if ((ROBIN_JEV_MODES as readonly string[]).includes(value)) {
    return value as RobinJevMode;
  }
  throw new Error(`Invalid jev-mode '${raw}'. Allowed values: ${ROBIN_JEV_MODES.join(", ")}`);
}

export type TriageDecision = {
  passes: 0 | 1 | 2;
  effort: "none" | "low" | "high";
  changeClass: string;
  risk: number;
  pAdversarial: number;
  pHiddenDefect: number;
  reason?: string;
  usages: JevUsage[];
};

const TRIAGE_STATE_MAX_CHARS = 10_000;
const DEFAULT_DEDUP_MAX_PAIRS_PER_FILE = 15;

export async function triagePieceWithJev(
  jev: JevClient,
  pieceDiff: string,
  mode: "conservative" | "balanced" = "balanced"
): Promise<TriageDecision> {
  const files = splitDiffIntoFiles(pieceDiff);
  if (files.length !== 1) {
    // Packed multi-file pieces (>64-file PRs) or headerless fragments always receive full 2-pass review.
    return {
      passes: 2,
      effort: "high",
      changeClass: "packed_multi_file",
      risk: 4,
      pAdversarial: 1,
      pHiddenDefect: 1,
      reason: files.length > 1 ? `packed-piece (${files.length} files)` : "unparsed-piece",
      usages: [],
    };
  }
  const [{ path: filePath, content }] = files;
  try {
    const decision = await triageFileChunkWithJev(jev, filePath, content, mode);
    if (content.length > TRIAGE_STATE_MAX_CHARS && decision.passes === 0) {
      return {
        ...decision,
        passes: 1,
        effort: "low",
        reason: `large-diff-floor (${content.length} chars > ${TRIAGE_STATE_MAX_CHARS})`,
      };
    }
    return decision;
  } catch (error) {
    core.warning(`Jev triage failed for ${filePath}; failing closed to full 2-pass review: ${error}`);
    return {
      passes: 2,
      effort: "high",
      changeClass: "triage_error_fallback",
      risk: 4,
      pAdversarial: 1,
      pHiddenDefect: 1,
      reason: "jev-triage-error",
      usages: [],
    };
  }
}

export async function triageFileChunkWithJev(
  jev: JevClient,
  filePath: string,
  diffChunk: string,
  mode: "conservative" | "balanced" = "balanced"
): Promise<TriageDecision> {
  const usages: JevUsage[] = [];
  const neverSkip = filePath.startsWith(".github/");

  const state = `FILE PATH: ${filePath}\n\n=== FILE DIFF ===\n${diffChunk.slice(0, TRIAGE_STATE_MAX_CHARS)}`;
  const s1 = await jev.ask(state, {
    change_class: {
      type: "choice",
      criteria: {
        generated_or_cosmetic:
          "Generated manifests/schemas/contracts (*.generated.*, openapi.json, CallableManifest, lockfiles), .env.example, Xcode project.pbxproj, deleted-only files, static assets, or pure formatting/comment edits.",
        unit_test_or_internal_docs:
          "Unit test files (test_*.py, *.test.*, *Tests.swift), internal developer README/runbook markdown docs, or package metadata.",
        compliance_or_ci_script:
          "CI/shell validation scripts (*.sh, .github/**), public legal/privacy/policy HTML pages, iOS PrivacyInfo.xcprivacy, Info.plist, or user-facing permission/localization strings (*.xcstrings).",
        behavioral_code:
          "Application, backend, iOS, CLI, or runtime logic, state, networking, storage, security, billing, or math.",
      },
      instructions: "Classify what kind of file and change this diff makes.",
    },
    risk: {
      type: "score",
      criteria: [
        "0: impossible to cause a bug, regression, false test pass, or compliance/policy error",
        "1: very low risk trivial/generated/boilerplate edit",
        "2: moderate risk (could have a subtle bug or contract mismatch)",
        "3: high risk behavioral, privacy, concurrency, CI gate, or API contract change",
        "4: critical defect surface (auth, billing, persistence, parsing, security, compliance)",
      ],
      instructions: "Rate the risk that this file diff contains a real defect, broken CI check, false-passing test, or wrong compliance/policy claim.",
    },
    adversarial_surface: {
      type: "choice",
      criteria: {
        yes: "Diff touches input/flag/path parsing, concurrency/async/caching/persistence, boundary math/caps, privacy/permissions, API contracts, CI validation scripts, or public policy/compliance claims.",
        no: "Simple straightforward, generated, or boilerplate change with no subtle edge-case, concurrency, security, CI-gate, or compliance surface.",
      },
      instructions: "Does this diff warrant a second adversarial review pass in addition to a standard pass?",
    },
  });
  usages.push(s1.usage);

  const changeClass = (s1.answers.change_class as JevChoiceAnswer).choice;
  const risk = (s1.answers.risk as JevScoreAnswer).score;
  const pAdversarial = (s1.answers.adversarial_surface as JevChoiceAnswer).probabilities.yes;

  let pHiddenDefect = 0;
  if (!neverSkip && changeClass === "unit_test_or_internal_docs" && risk < 1.8) {
    const s2 = await jev.ask(state, {
      hidden_defect_risk: {
        type: "choice",
        criteria: {
          yes: "Weakens a CI/security gate, introduces a silently false-passing assertion on critical safety logic, or makes a public compliance/privacy misstatement.",
          no: "Routine unit test coverage, internal developer docs/README, or harmless test scaffolding.",
        },
        instructions: "Could this test or internal doc file harbor a real safety/compliance defect or silently weakened gate?",
      },
    });
    usages.push(s2.usage);
    pHiddenDefect = (s2.answers.hidden_defect_risk as JevChoiceAnswer).probabilities.yes;
  }

  let passes: 0 | 1 | 2;
  let effort: "none" | "low" | "high";
  const genSkipMax = mode === "conservative" ? 1.45 : 1.85;
  const docSkipMax = mode === "conservative" ? 1.15 : 1.55;
  const onePassRiskMax = mode === "conservative" ? 1.90 : 2.25;
  const onePassAdvMax = mode === "conservative" ? 0.50 : 0.62;

  if (!neverSkip && changeClass === "generated_or_cosmetic" && risk < genSkipMax) {
    passes = 0;
    effort = "none";
  } else if (!neverSkip && changeClass === "unit_test_or_internal_docs" && risk < docSkipMax && pHiddenDefect < 0.45) {
    passes = 0;
    effort = "none";
  } else if (changeClass === "compliance_or_ci_script") {
    if (risk < 2.0 && pAdversarial < 0.55) {
      passes = 1;
      effort = "low";
    } else {
      passes = 2;
      effort = "high";
    }
  } else if (risk < onePassRiskMax && pAdversarial < onePassAdvMax) {
    passes = 1;
    effort = "low";
  } else {
    passes = 2;
    effort = "high";
  }

  return { passes, effort, changeClass, risk, pAdversarial, pHiddenDefect, usages };
}

const HUNK_RE = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm;

export function focusedHeadAroundDiff(headText: string, fileDiff: string, radius = 60, maxChars = 18_000): string {
  if (headText.length <= maxChars) return headText;
  const lines = headText.split("\n");
  const ranges: Array<[number, number]> = [];
  for (const m of fileDiff.matchAll(HUNK_RE)) {
    const start = Math.max(1, Number(m[1]) - radius);
    const count = Number(m[2] || "1");
    const end = Math.min(lines.length, Number(m[1]) + count + radius);
    if (ranges.length > 0 && start <= ranges[ranges.length - 1][1] + 5) {
      ranges[ranges.length - 1][1] = Math.max(ranges[ranges.length - 1][1], end);
    } else {
      ranges.push([start, end]);
    }
  }
  if (ranges.length === 0) return headText.slice(0, maxChars);
  const parts: string[] = [];
  for (const [s, e] of ranges) {
    parts.push(`--- lines ${s}..${e} ---`);
    for (let ln = s; ln <= e; ln++) parts.push(`${ln}: ${lines[ln - 1] ?? ""}`);
  }
  return parts.join("\n").slice(0, maxChars);
}

export type JevCandidateVerdict = {
  score: number;
  pValid: number;
  pIntro: number;
  confScore: number;
  approved: boolean;
  disposition: "approve" | "reject" | "escalate";
  reason: string;
  usages: JevUsage[];
};

export async function verifyCandidateWithJev(
  jev: JevClient,
  input: {
    file: string;
    description: string;
    severity?: string;
    fileDiff: string;
    headFile: string;
    contractEvidence?: string;
  },
  thresholds = { standalone: 0.65, hybridLo: 0.30, hybridHi: 0.72 }
): Promise<JevCandidateVerdict> {
  if (!input.fileDiff.trim()) {
    // Missing per-file diff: fail closed to frontier escalation rather than risking false contradiction.
    return {
      score: 0.5,
      pValid: 0.5,
      pIntro: 0.5,
      confScore: 2,
      approved: false,
      disposition: "escalate",
      reason: "missing per-file diff; escalated to frontier gate",
      usages: [],
    };
  }
  const headSlice = focusedHeadAroundDiff(input.headFile, input.fileDiff, 60, 18_000);
  const contractBlock = input.contractEvidence
    ? `\n\n=== EXACT-HEAD CONTRACT EVIDENCE ===\n${input.contractEvidence.slice(0, 6_000)}`
    : "";
  const state = [
    `FILE: ${input.file}`,
    input.severity ? `SEVERITY: ${input.severity}` : "",
    `CANDIDATE FINDING: ${input.description}`,
    "",
    "=== FILE PR DIFF ('-' removed, '+' added) ===",
    input.fileDiff.slice(0, 16_000),
    "",
    "=== EXACT HEAD FILE AROUND CHANGED HUNKS ===",
    headSlice,
    contractBlock,
  ].filter(Boolean).join("\n");

  try {
    const resp = await jev.ask(state, {
      contradicted_or_fixed: {
        type: "choice",
        criteria: {
          valid_unfixed: "The candidate finding describes a concrete defect that is NOT fixed or contradicted by the EXACT HEAD FILE.",
          contradicted_or_fixed: "The EXACT HEAD FILE or '+' lines in the PR DIFF clearly ALREADY FIX, HANDLE, OR CONTRADICT the candidate finding.",
        },
        instructions:
          "Check whether the EXACT HEAD FILE or '+' lines in the PR DIFF clearly disprove/already fix the CANDIDATE FINDING. " +
          "Choose 'contradicted_or_fixed' ONLY if you can verify from the supplied code that the safeguard/fix is already present or the claim is factually false.",
      },
      pr_introduced: {
        type: "choice",
        criteria: {
          yes: "The PR diff introduced, worsened, or failed to update the code described in the finding.",
          no: "The PR diff actually fixed the finding (moving from broken '-' to fixed '+'), or did not cause it.",
        },
        instructions: "Checking '-' vs '+' lines carefully: did this PR introduce/leave this defect (yes), or did '+' lines fix it (no)?",
      },
      confidence_score: {
        type: "score",
        criteria: [
          "0: clearly false, contradicted, or fixed by '+' lines",
          "1: likely false, stale, or speculative style nit",
          "2: uncertain / needs second look",
          "3: likely real concrete defect introduced by PR",
          "4: definite concrete defect visible in diff + HEAD",
        ],
        instructions: "Rate confidence that this finding is a concrete, unfixed defect introduced by this PR and should be APPROVED.",
      },
    });

    const pValid = (resp.answers.contradicted_or_fixed as JevChoiceAnswer).probabilities.valid_unfixed;
    const pIntro = (resp.answers.pr_introduced as JevChoiceAnswer).probabilities.yes;
    const confScore = (resp.answers.confidence_score as JevScoreAnswer).score;
    const score = 0.40 * pValid + 0.35 * pIntro + 0.25 * (confScore / 4.0);

    const disposition: "approve" | "reject" | "escalate" =
      score <= thresholds.hybridLo ? "reject" : score >= thresholds.hybridHi ? "approve" : "escalate";

    return {
      score,
      pValid,
      pIntro,
      confScore,
      approved: score >= thresholds.standalone,
      disposition,
      reason: `jev score=${score.toFixed(3)} (pValid=${pValid.toFixed(2)}, pIntro=${pIntro.toFixed(2)}, conf=${confScore.toFixed(2)}/4)`,
      usages: [resp.usage],
    };
  } catch (error) {
    core.warning(`Jev precision gate failed for ${input.file}; escalating candidate to frontier gate: ${error}`);
    return {
      score: 0.5,
      pValid: 0.5,
      pIntro: 0.5,
      confScore: 2,
      approved: false,
      disposition: "escalate",
      reason: "jev-gate-error; escalated to frontier gate",
      usages: [],
    };
  }
}

export async function deduplicateApprovedWithJev(
  jev: JevClient,
  approved: PrecisionCandidate[],
  maxPairsPerFile = DEFAULT_DEDUP_MAX_PAIRS_PER_FILE
): Promise<{ kept: PrecisionCandidate[]; dropped: number; usages: JevUsage[] }> {
  const kept: PrecisionCandidate[] = [];
  const usages: JevUsage[] = [];
  const pairsCheckedByFile = new Map<string, number>();
  let dropped = 0;

  for (const cand of approved) {
    const fileKey = cand.finding.file || "";
    const sameFile = fileKey ? kept.filter((k) => k.finding.file === fileKey) : [];
    let isDup = false;
    for (const existing of sameFile) {
      const checked = pairsCheckedByFile.get(fileKey) ?? 0;
      if (checked >= maxPairsPerFile) break;
      pairsCheckedByFile.set(fileKey, checked + 1);
      const state = [
        `FILE: ${fileKey}`,
        `FINDING A [${existing.severity} line=${existing.finding.line ?? "?"}]: ${existing.finding.description}`,
        `FINDING B [${cand.severity} line=${cand.finding.line ?? "?"}]: ${cand.finding.description}`,
      ].join("\n");
      try {
        const resp = await jev.ask(state, {
          same_root_cause: {
            type: "choice",
            criteria: {
              same_root_cause: "FINDING A and FINDING B describe the exact same underlying bug/root cause in this file (merely paraphrased by two passes).",
              distinct_bugs: "FINDING A and FINDING B describe genuinely different bugs or failure mechanisms.",
            },
            instructions: "Do FINDING A and FINDING B report the same underlying root cause, or two distinct bugs?",
          },
        });
        usages.push(resp.usage);
        const ans = resp.answers.same_root_cause as JevChoiceAnswer;
        if (ans.choice === "same_root_cause" && ans.probabilities.same_root_cause >= 0.65) {
          isDup = true;
          dropped += 1;
          const order = { high: 3, medium: 2, low: 1, suggestions: 0 } as const;
          if (order[cand.severity] > order[existing.severity]) {
            const idx = kept.indexOf(existing);
            if (idx >= 0) kept[idx] = cand;
          }
          break;
        }
      } catch (error) {
        core.warning(`Jev dedup failed for ${fileKey}; keeping both findings: ${error}`);
      }
    }
    if (!isDup) kept.push(cand);
  }

  return { kept, dropped, usages };
}
