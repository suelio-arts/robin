import { readFileSync } from "fs";
import { homedir } from "os";
import { join } from "path";

export const JEV_API_URL = "https://api.typesafe.ai/v1/systemone";
export const JEV_MODEL = "jev-1.13.0";
export const JEV_USD_PER_INPUT_TOKEN = 0.042 / 1_000_000;
const DEFAULT_JEV_TIMEOUT_MS = 15_000;
const DEFAULT_JEV_MAX_ATTEMPTS = 2;

export type JevChoiceQuestion = {
  type: "choice";
  criteria: Record<string, string>;
  instructions: string;
};

export type JevScoreQuestion = {
  type: "score";
  criteria: readonly string[];
  instructions: string;
};

export type JevQuestion = JevChoiceQuestion | JevScoreQuestion;

export type JevChoiceAnswer = {
  choice: string;
  probabilities: Record<string, number>;
  confidence?: number;
};

export type JevScoreAnswer = {
  score: number;
  confidence?: number;
};

export type JevAnswer = JevChoiceAnswer | JevScoreAnswer;

export type JevUsage = {
  inputTokens: number;
  outputTokens: number;
  usd: number;
  durationMs: number;
};

export type JevResponse = {
  answers: Record<string, JevAnswer>;
  usage: JevUsage;
};

export class JevHttpError extends Error {
  readonly retryable: boolean;
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
    this.name = "JevHttpError";
    this.retryable = status === 429 || status >= 500;
  }
}

export class JevResponseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "JevResponseError";
  }
}

/**
 * Extracts only `TYPESAFE_API_KEY` from `~/.credentials/mix/env/backend.env` without
 * mutating `process.env`. Only used on trusted self-hosted `rolly-agent` runners.
 */
function readRollyTypesafeKey(): string | undefined {
  const home = process.platform === "darwin" ? "/Users/rolly" : homedir();
  const envPath = join(home, ".credentials", "mix", "env", "backend.env");
  try {
    const text = readFileSync(envPath, "utf8");
    for (const rawLine of text.split("\n")) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;
      const match = line.match(/^TYPESAFE_API_KEY\s*=\s*(.+)$/);
      if (match) {
        const value = match[1].trim().replace(/^["']|["']$/g, "");
        if (value) return value;
      }
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export function resolveJevApiKey(options: {
  inputKey?: string;
  allowRollyEnv?: boolean;
}): string | undefined {
  const direct = options.inputKey?.trim();
  if (direct) return direct;
  const fromEnv = process.env.TYPESAFE_API_KEY?.trim();
  if (fromEnv) return fromEnv;
  if (options.allowRollyEnv) return readRollyTypesafeKey();
  return undefined;
}

function validateAnswers(
  questions: Record<string, JevQuestion>,
  rawAnswers: unknown
): Record<string, JevAnswer> {
  if (!rawAnswers || typeof rawAnswers !== "object" || Array.isArray(rawAnswers)) {
    throw new JevResponseError("Jev response missing answers object");
  }
  const src = rawAnswers as Record<string, unknown>;
  const validated: Record<string, JevAnswer> = {};
  for (const [qId, spec] of Object.entries(questions)) {
    const raw = src[qId];
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new JevResponseError(`Jev response missing answer for '${qId}'`);
    }
    const obj = raw as Record<string, unknown>;
    if (spec.type === "choice") {
      if (typeof obj.choice !== "string" || !Object.prototype.hasOwnProperty.call(spec.criteria, obj.choice)) {
        throw new JevResponseError(`Jev choice answer '${qId}' outside declared criteria`);
      }
      if (!obj.probabilities || typeof obj.probabilities !== "object" || Array.isArray(obj.probabilities)) {
        throw new JevResponseError(`Jev choice answer '${qId}' missing probabilities`);
      }
      const rawProbs = obj.probabilities as Record<string, unknown>;
      const probabilities: Record<string, number> = {};
      for (const key of Object.keys(spec.criteria)) {
        const p = rawProbs[key];
        if (typeof p !== "number" || !Number.isFinite(p) || p < 0 || p > 1) {
          throw new JevResponseError(`Jev choice answer '${qId}' missing valid probability for '${key}'`);
        }
        probabilities[key] = p;
      }
      validated[qId] = {
        choice: obj.choice,
        probabilities,
        ...(typeof obj.confidence === "number" && Number.isFinite(obj.confidence) ? { confidence: obj.confidence } : {}),
      };
    } else {
      const maxScore = Math.max(0, spec.criteria.length - 1);
      if (typeof obj.score !== "number" || !Number.isFinite(obj.score) || obj.score < 0 || obj.score > maxScore) {
        throw new JevResponseError(`Jev score answer '${qId}' outside 0..${maxScore}`);
      }
      validated[qId] = {
        score: obj.score,
        ...(typeof obj.confidence === "number" && Number.isFinite(obj.confidence) ? { confidence: obj.confidence } : {}),
      };
    }
  }
  return validated;
}

export type JevClientOptions = {
  apiKey: string;
  timeoutMs?: number;
  maxAttempts?: number;
  fetchImpl?: typeof fetch;
};

export class JevClient {
  private readonly apiKey: string;
  private readonly timeoutMs: number;
  private readonly maxAttempts: number;
  private readonly fetchImpl: typeof fetch;
  readonly stats = { calls: 0, inputTokens: 0, outputTokens: 0, usd: 0 };

  constructor(options: JevClientOptions) {
    if (!options.apiKey.trim()) {
      throw new Error("JevClient requires a non-empty TYPESAFE_API_KEY");
    }
    this.apiKey = options.apiKey.trim();
    this.timeoutMs = options.timeoutMs ?? DEFAULT_JEV_TIMEOUT_MS;
    this.maxAttempts = Math.max(1, options.maxAttempts ?? DEFAULT_JEV_MAX_ATTEMPTS);
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async ask(state: string, questions: Record<string, JevQuestion>): Promise<JevResponse> {
    const body = JSON.stringify({ model: JEV_MODEL, state, questions });
    let lastError: unknown;
    for (let attempt = 1; attempt <= this.maxAttempts; attempt++) {
      const started = Date.now();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      let resp: Response;
      let raw: {
        answers?: unknown;
        usage?: { input_tokens?: unknown; output_tokens?: unknown };
      };
      try {
        resp = await this.fetchImpl(JEV_API_URL, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${this.apiKey}`,
            "Content-Type": "application/json",
          },
          body,
          signal: controller.signal,
        });
        if (!resp.ok) {
          const text = await resp.text().catch(() => "");
          const err = new JevHttpError(resp.status, `Jev HTTP ${resp.status}: ${text.slice(0, 200)}`);
          lastError = err;
          if (err.retryable && attempt < this.maxAttempts) {
            await new Promise((r) => setTimeout(r, 500 * attempt));
            continue;
          }
          throw err;
        }
        raw = (await resp.json()) as {
          answers?: unknown;
          usage?: { input_tokens?: unknown; output_tokens?: unknown };
        };
      } catch (err) {
        if (err instanceof JevHttpError) throw err;
        lastError = err;
        if (attempt < this.maxAttempts) {
          await new Promise((r) => setTimeout(r, 500 * attempt));
          continue;
        }
        throw err;
      } finally {
        clearTimeout(timer);
      }
      const inputTokens = typeof raw.usage?.input_tokens === "number" && Number.isFinite(raw.usage.input_tokens) && raw.usage.input_tokens >= 0
        ? Math.round(raw.usage.input_tokens)
        : 0;
      const outputTokens = typeof raw.usage?.output_tokens === "number" && Number.isFinite(raw.usage.output_tokens) && raw.usage.output_tokens >= 0
        ? Math.round(raw.usage.output_tokens)
        : 0;
      const usd = inputTokens * JEV_USD_PER_INPUT_TOKEN;
      const durationMs = Date.now() - started;
      this.stats.calls += 1;
      this.stats.inputTokens += inputTokens;
      this.stats.outputTokens += outputTokens;
      this.stats.usd += usd;

      const answers = validateAnswers(questions, raw.answers);
      return {
        answers,
        usage: { inputTokens, outputTokens, usd, durationMs },
      };
    }
    throw lastError;
  }
}
