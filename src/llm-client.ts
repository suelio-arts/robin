import {beginLlmUsageAttempt, finishLlmUsageAttempt, readLlmTokenUsage,
  type LlmProviderOptions, type LlmTokenUsage} from "./llm-usage";
import { OpenAI } from "openai";
import {
  DEFAULT_LLM_COMPLETION_ATTEMPTS,
  DEFAULT_LLM_ROUTER_FIRST_CHUNK_MS,
  DEFAULT_LLM_TIMEOUT_MS,
} from "./config";
import {
  computeRetryDelayMs,
  delayMs,
  getLlmCompletionAttemptCount,
  isOpenRouterRouterModel,
  isRetriableLlmError,
  openRouterStallError,
  resolveLlmTimeoutMs,
  shouldUseJsonResponseMode,
} from "./llm-retry";
import * as core from "@actions/core";
import { execFile } from "child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "fs/promises";
import { homedir, tmpdir } from "os";
import { join } from "path";
import { subscriptionLimitFromStderr } from "./subscription-limit";
import { type CallSpan, currentStage } from "./review-timing";
/** `llm-base-url` value selecting the trusted self-hosted Rolly runner's local seats. */
const LOCAL_AGENT_URL = "rolly-agent";
const HOME = process.platform === "darwin" ? "/Users/rolly" : homedir();
const DARMA = `${HOME}/.local/bin/darma`;
type T3Instance = "claudeAgent" | "codex" | "codex-personal" | "antigravity";
/** darma's provenance provider name for each T3 instance. */
const T3_PROVIDERS: Record<T3Instance, string> = {
  claudeAgent: "claude",
  codex: "codex",
  "codex-personal": "codex",
  antigravity: "antigravity",
};
const SUBSCRIPTION_FAMILIES: Record<string, {instance: T3Instance; model: string}> = {
  "astra-6.3": {instance: "codex", model: "gpt-6.3-astra"},
  "astra-6.3-personal": {instance: "codex-personal", model: "gpt-6.3-astra"},
  "sol-6.2": {instance: "codex", model: "gpt-6.2-sol"},
  "luna-6": {instance: "codex", model: "gpt-6-luna"},
  "luna-6-personal": {instance: "codex-personal", model: "gpt-6-luna"},
  "opus-5-6": {instance: "claudeAgent", model: "claude-opus-5-6"},
  "sonnet-5-6": {instance: "claudeAgent", model: "claude-sonnet-5-6"},
  "gemini-4-carbon": {instance: "antigravity", model: "gemini-4-carbon"},
};
const SEAT_EFFORTS = ["low", "medium", "high"] as const;
interface SubscriptionSeat {
  instance: T3Instance;
  model: string;
  effort: typeof SEAT_EFFORTS[number];
}
/** `<family>-<effort>-subscription`: one tool-free `darma t3 run` on that T3 account. */
const SUBSCRIPTION_SEATS: ReadonlyMap<string, SubscriptionSeat> = new Map(
  Object.entries(SUBSCRIPTION_FAMILIES).flatMap(([family, seat]) =>
    SEAT_EFFORTS.map((effort) => [`${family}-${effort}-subscription`, {...seat, effort}] as const)));
// DeepSeek is the one API-billed exception to subscription-only seats.
const DEPLOY_SEAT = "deepseek-v4.1-flash-deploy";
const DEPLOY_SCRIPT = join(__dirname, "../scripts/deploy-completion.py");
const DEPLOY_RECEIPT = {provider: "deploy", auth: "api", model: "deepseek-ai/deepseek-v4.1-flash-1214", effort: "high"} as const;
export const LOCAL_AGENT_COMPLETION_CONTRACT = [
  "Act as a stateless model completion, not an autonomous coding agent.",
  "Do not call tools, run commands, read files, browse, or inspect any repository.",
  "Use only the evidence supplied in this prompt and return the requested response immediately.",
].join(" ");

/** A completion that hit its output-token limit; callers can split the input and retry. */
export class CompletionLengthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CompletionLengthError";
  }
}

export function isCompletionLengthError(error: unknown): error is CompletionLengthError {
  return error instanceof CompletionLengthError;
}

function deployErrorFromStderr(
  stderr: string,
  error: { killed?: boolean; signal?: NodeJS.Signals | null },
  timeoutSeconds?: string
): Error {
  if (error.killed || error.signal === "SIGTERM" || error.signal === "SIGKILL") {
    return new Error(
      timeoutSeconds
        ? `Robin Deploy completion failed: timed out after ${timeoutSeconds} seconds.`
        : "Robin Deploy completion failed: process was terminated."
    );
  }
  const line = stderr
    .split("\n")
    .map((part) => part.trim())
    .find((part) => part.startsWith("Robin Deploy completion failed:"));
  if (line) {
    return line.includes("finish_reason='length'") || line.includes('finish_reason="length"')
      ? new CompletionLengthError(line)
      : new Error(line);
  }
  return new Error("Robin Deploy completion failed: unexpected completion script error.");
}

function runFile(file: string, args: string[], options: { timeout: number; maxBuffer: number; env?: NodeJS.ProcessEnv }): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, args, options, (error, stdout, stderr) => error
      ? reject(subscriptionLimitFromStderr(String(stderr)) ||
        (args[0] === DEPLOY_SCRIPT
          ? deployErrorFromStderr(String(stderr), error, args[2])
          : file === DARMA && /: timed out\s*$/.test(String(stderr))
            ? new Error(`Subscription model call timed out after ${args[args.indexOf("--timeout") + 1]} seconds.`)
            : error))
      : resolve(String(stdout)));
  });
}

interface DarmaMeta {
  session?: string;
  instance?: string;
  provider?: string;
  auth?: string;
  model?: string;
  effort?: string;
  duration_seconds?: number;
  events?: string;
}

interface UsageEvent {
  type?: string;
  usage?: {
    input_tokens?: number;
    cached_input_tokens?: number;
    cache_read_input_tokens?: number;
    cache_creation_input_tokens?: number;
    output_tokens?: number;
    reasoning_output_tokens?: number;
  };
}

/** Token usage from darma's events file: Codex `turn.completed`, Claude's final `result`. */
async function readEventUsage(events: string): Promise<LlmTokenUsage> {
  const usage = {inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0};
  let usageEvents = 0;
  for (const line of (await readFile(events, "utf8")).split("\n")) {
    if (!line.trim()) continue;
    const event = JSON.parse(line) as UsageEvent;
    if ((event.type !== "turn.completed" && event.type !== "result") || !event.usage) continue;
    const counters = [
      (event.usage.input_tokens ?? 0) + (event.usage.cache_read_input_tokens ?? 0) + (event.usage.cache_creation_input_tokens ?? 0),
      event.usage.cached_input_tokens ?? event.usage.cache_read_input_tokens,
      event.usage.output_tokens,
      event.usage.reasoning_output_tokens,
    ].map((value) => value ?? 0);
    if (!counters.every((value) => Number.isInteger(value) && value >= 0)) {
      throw new Error("Invalid subscription token usage");
    }
    usageEvents += 1;
    usage.inputTokens += counters[0];
    usage.cachedInputTokens += counters[1];
    usage.outputTokens += counters[2];
    usage.reasoningOutputTokens += counters[3];
  }
  if (usageEvents === 0) throw new Error("Subscription completion emitted no token usage");
  return usage;
}

/**
 * darma's receipt must name the requested seat on a subscription. Antigravity
 * reports no events file, so it carries call ID and provenance without usage.
 */
async function readSubscriptionReceipt(resultPath: string, seat: SubscriptionSeat):
    Promise<Pick<ChatCompletionResult, "callId" | "provenance" | "usage">> {
  const meta = JSON.parse(await readFile(`${resultPath}.meta.json`, "utf8")) as DarmaMeta;
  const provenance = {provider: T3_PROVIDERS[seat.instance], auth: "subscription", model: seat.model, effort: seat.effort};
  if (!meta.session || (meta.instance !== undefined && meta.instance !== seat.instance) ||
      meta.provider !== provenance.provider || meta.auth !== provenance.auth ||
      meta.model !== provenance.model || meta.effort !== provenance.effort) {
    throw new Error("Invalid subscription completion receipt");
  }
  const durationMs = typeof meta.duration_seconds === "number" ? meta.duration_seconds * 1000 : undefined;
  return {
    callId: meta.session,
    provenance,
    ...(meta.events ? {usage: {...await readEventUsage(meta.events), durationMs}} : {}),
  };
}

export interface ChatCompletionResult {
  content: string;
  model?: string;
  callId?: string;
  provenance?: {
    provider: string;
    auth: string;
    model: string;
    effort: string;
  };
  usage?: LlmTokenUsage;
}

export type LlmProgressHandler = (detail: string) => void | Promise<void>;
export type ReasoningEffort = "low" | "medium" | "high";
export interface LlmMetrics {
  calls: number;
  durationMs: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  reasoningOutputTokens: number;
}

export class LLMClient {
  private client: OpenAI;
  private model: string;
  private maxOutputTokens?: number;
  private maxAttempts: number;
  private routerModel: boolean;
  private onProgress?: LlmProgressHandler;
  private reasoningEffort?: ReasoningEffort;
  private localAgent: boolean;
  private timeoutMs: number;
  private providerOptions: LlmProviderOptions;
  private startedAt = Date.now();
  private metrics = {calls: 0, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0};
  private inFlight = 0;
  readonly calls: CallSpan[] = [];

  constructor(
    baseUrl: string,
    apiKey: string,
    model: string,
    maxOutputTokens?: number,
    timeoutMs = DEFAULT_LLM_TIMEOUT_MS,
    maxAttempts = DEFAULT_LLM_COMPLETION_ATTEMPTS,
    onProgress?: LlmProgressHandler,
    reasoningEffort?: ReasoningEffort,
    providerOptions: LlmProviderOptions = {}
  ) {
    this.model = model;
    this.localAgent = baseUrl === LOCAL_AGENT_URL;
    if (this.localAgent && model !== DEPLOY_SEAT && !SUBSCRIPTION_SEATS.has(model)) {
      throw new Error(`Unsupported Robin local agent: ${model}`);
    }
    this.routerModel = isOpenRouterRouterModel(model);
    this.onProgress = onProgress;
    this.reasoningEffort = reasoningEffort;
    this.providerOptions = providerOptions;
    this.maxOutputTokens =
      maxOutputTokens && Number.isFinite(maxOutputTokens) && maxOutputTokens > 0
        ? maxOutputTokens
        : undefined;
    this.maxAttempts = getLlmCompletionAttemptCount(maxAttempts, model);
    const effectiveTimeoutMs = resolveLlmTimeoutMs(model, timeoutMs);
    this.timeoutMs = effectiveTimeoutMs;

    core.info(
      `Initializing LLM client: baseUrl=${baseUrl}, model=${model}, timeout=${effectiveTimeoutMs} ms, maxAttempts=${this.maxAttempts}`
    );

    // ponytail: chatCompletion owns retries; SDK maxRetries × 10-min timeout burned whole job budgets
    this.client = new OpenAI({
      baseURL: baseUrl,
      apiKey: apiKey || "ollama",
      maxRetries: 0,
      timeout: effectiveTimeoutMs,
    });

    if (this.routerModel) {
      core.info(
        `OpenRouter router model — ${DEFAULT_LLM_ROUTER_FIRST_CHUNK_MS / 1000}s first-chunk stall detect, ${effectiveTimeoutMs / 1000}s stream cap, provider fallbacks.`
      );
    }
  }

  private retryContext() {
    return { model: this.model };
  }

  private async progress(detail: string): Promise<void> {
    if (!this.onProgress) return;
    try {
      await this.onProgress(detail);
    } catch (error) {
      core.warning(`LLM progress update failed (non-fatal): ${error}`);
    }
  }

  /** Records every completed call's wall time, stage and concurrency on `calls`. */
  async chatCompletion(
    systemPrompt: string,
    userContent: string,
    jsonResponseMode = false,
    effortOverride?: ReasoningEffort
  ): Promise<ChatCompletionResult> {
    const stage = currentStage();
    const startMs = Date.now();
    this.inFlight += 1;
    const inFlight = this.inFlight;
    let result: ChatCompletionResult | undefined;
    try {
      result = await this.completion(systemPrompt, userContent, jsonResponseMode, effortOverride);
      return result;
    } finally {
      const span: CallSpan = {...stage, startMs, endMs: Date.now(), providerMs: result?.usage?.durationMs,
        inFlight, failed: result === undefined};
      this.calls.push(span);
      core.info(`Robin call: ${this.model} · ${stage?.stage ?? "unattributed"}`
        + (stage?.piece === undefined ? "" : ` · piece ${stage.piece}`)
        + ` · ${span.endMs - startMs}ms wall · client queue 0ms`
        + (span.providerMs === undefined ? "" : ` · provider ${span.providerMs.toFixed(0)}ms`)
        + (span.failed ? " · failed" : ""));
      this.inFlight -= 1;
    }
  }

  private async completion(
    systemPrompt: string,
    userContent: string,
    jsonResponseMode: boolean,
    effortOverride?: ReasoningEffort
  ): Promise<ChatCompletionResult> {
    if (this.localAgent) {
      const result = await this.localAgentCompletion(systemPrompt, userContent, effortOverride);
      this.recordMetrics(result);
      return result;
    }
    let lastFinishReason = "unknown";
    let lastError: unknown;

    for (let attempt = 1; attempt <= this.maxAttempts; attempt++) {
      const useJson = shouldUseJsonResponseMode(attempt, jsonResponseMode);

      try {
        core.info(`LLM attempt ${attempt}/${this.maxAttempts}: waiting for provider...`);
        await this.progress(
          `Waiting for provider (attempt ${attempt}/${this.maxAttempts})…`
        );
        const request = this.buildRequest(systemPrompt, userContent, useJson, effortOverride);
        const result = this.routerModel
          ? await this.streamChatCompletion(request)
          : await this.blockingChatCompletion(request);
        const { content, model: resolvedModel } = result;

        if (content) {
          if (!this.routerModel) {
            this.logResolvedModel(resolvedModel || this.model);
          }
          this.recordMetrics(result);
          return result;
        }

        lastFinishReason = "empty";
        core.warning(
          `LLM attempt ${attempt}/${this.maxAttempts}: empty content${useJson ? " (json mode)" : ""}`
        );
      } catch (error) {
        lastError = error;
        core.warning(`LLM attempt ${attempt}/${this.maxAttempts} failed: ${error}`);

        if (!isRetriableLlmError(error, this.retryContext()) || attempt === this.maxAttempts) {
          core.error(`LLM API error: ${error}`);
          throw new Error(`Failed to get response from LLM: ${error}`);
        }
      }

      if (attempt < this.maxAttempts) {
        const waitMs = computeRetryDelayMs(attempt, this.retryContext());
        const reason = lastError instanceof Error ? lastError.message : "empty response";
        core.info(`Retrying LLM request in ${waitMs} ms (attempt ${attempt + 1}/${this.maxAttempts})...`);
        await this.progress(
          `Attempt ${attempt} did not succeed (${reason}). Retrying in ${Math.round(waitMs / 1000)}s…`
        );
        await delayMs(waitMs);
      }
    }

    if (lastError && isRetriableLlmError(lastError, this.retryContext())) {
      core.error(`LLM API error after ${this.maxAttempts} attempts: ${lastError}`);
      throw new Error(
        `Failed to get response from LLM after ${this.maxAttempts} attempts: ${lastError}`
      );
    }

    throw new Error(
      `Empty response from LLM after ${this.maxAttempts} attempts (finish_reason=${lastFinishReason})`
    );
  }

  getMetrics(): LlmMetrics {
    return {...this.metrics, durationMs: Date.now() - this.startedAt};
  }

  private recordMetrics(result: ChatCompletionResult): void {
    this.metrics.calls += 1;
    if (!result.usage) return;
    this.metrics.inputTokens += result.usage.inputTokens;
    this.metrics.cachedInputTokens += result.usage.cachedInputTokens;
    this.metrics.outputTokens += result.usage.outputTokens;
    this.metrics.reasoningOutputTokens += result.usage.reasoningOutputTokens;
  }

  private async localAgentCompletion(
    systemPrompt: string,
    userContent: string,
    effortOverride?: ReasoningEffort
  ): Promise<ChatCompletionResult> {
    let root: string | undefined;
    try {
      root = await mkdtemp(join(process.env.RUNNER_TEMP || tmpdir(), "robin-agent-"));
      const prompt = join(root, "prompt.md");
      const workdir = join(root, "context");
      await mkdir(workdir, { mode: 0o700 });
      await writeFile(prompt, [
        "# Completion contract",
        LOCAL_AGENT_COMPLETION_CONTRACT,
        "# System",
        systemPrompt,
        "# User",
        userContent,
      ].join("\n\n"), { mode: 0o600 });
      const timeoutSeconds = Math.max(1, Math.floor(this.timeoutMs / 1000));
      const baseSeat = SUBSCRIPTION_SEATS.get(this.model);
      if (!baseSeat) {
        const stdout = await runFile("/usr/bin/python3", [
          DEPLOY_SCRIPT, prompt, String(timeoutSeconds),
        ], {timeout: this.timeoutMs + 6000, maxBuffer: 10 * 1024 * 1024, env: {HOME, PATH: "/usr/bin:/bin"}});
        const result = JSON.parse(stdout) as ChatCompletionResult;
        const receipt = result.provenance;
        if (!result.content?.trim() || result.model !== this.model || !result.callId || !receipt ||
            Object.entries(DEPLOY_RECEIPT).some(([key, value]) => receipt[key as keyof typeof DEPLOY_RECEIPT] !== value)) {
          throw new Error("Invalid native completion receipt");
        }
        return result;
      }
      const seat = effortOverride ? {...baseSeat, effort: effortOverride} : baseSeat;
      // darma discovers the matching T3 root (~/.t3, ~/.t3-*) for the named instance
      // and writes its run directory under TMPDIR, inside `root`, removed below.
      const stdout = await runFile(DARMA, [
        "t3", "run",
        "--instance", seat.instance,
        "--model", seat.model,
        "--effort", seat.effort,
        "--prompt", prompt,
        "--workdir", workdir,
        "--timeout", String(timeoutSeconds),
      ], {timeout: this.timeoutMs + 10000, maxBuffer: 10 * 1024 * 1024,
        env: {HOME, PATH: `${HOME}/.local/bin:/usr/bin:/bin`, TMPDIR: root}});
      const resultPath = JSON.parse(stdout).result;
      if (typeof resultPath !== "string" || !resultPath.startsWith(`${root}/`)) {
        throw new Error("darma t3 run returned no result path");
      }
      const content = await readFile(resultPath, "utf8");
      if (!content.trim()) throw new Error("darma t3 run returned an empty result");
      return {content, model: this.model, ...await readSubscriptionReceipt(resultPath, seat)};
    } finally {
      if (root) await rm(root, { recursive: true, force: true });
    }
  }

  private async blockingChatCompletion(
    request: OpenAI.Chat.Completions.ChatCompletionCreateParams
  ): Promise<ChatCompletionResult> {
    const attempt = beginLlmUsageAttempt(this.providerOptions, this.model);
    let response: OpenAI.Chat.Completions.ChatCompletion;
    try {
      response = await this.client.chat.completions.create({...request, stream: false});
    } catch (error) {
      finishLlmUsageAttempt(attempt, rejectedProviderRequest(error) ? "rejected" : "failed", this.model);
      throw error;
    }
    const usage = readLlmTokenUsage(response.usage);
    finishLlmUsageAttempt(attempt, "completed", response.model || this.model, response.id, usage);
    return {content: this.extractMessageContent(response), model: response.model || this.model,
      callId: response.id, usage};
  }

  /** Stream so the first SSE chunk (model id) proves OpenRouter routed; abort if none arrives. */
  private async streamChatCompletion(
    request: OpenAI.Chat.Completions.ChatCompletionCreateParams
  ): Promise<ChatCompletionResult> {
    const firstChunkMs = DEFAULT_LLM_ROUTER_FIRST_CHUNK_MS;
    const controller = new AbortController();
    let gotFirstChunk = false;
    // ponytail: timer starts before create() so a hung TCP/connect also fails at firstChunkMs
    let stallTimer: ReturnType<typeof setTimeout> | undefined = setTimeout(() => {
      controller.abort();
    }, firstChunkMs);

    const clearStallTimer = () => {
      if (stallTimer) {
        clearTimeout(stallTimer);
        stallTimer = undefined;
      }
    };

    const attempt = beginLlmUsageAttempt(this.providerOptions, this.model);
    let resolvedModel = this.model;
    let callId: string | undefined;
    let usage: LlmTokenUsage | undefined;
    let requestAccepted = false;
    try {
      const stream = await this.client.chat.completions.create(
        { ...request, stream: true, ...(this.providerOptions.usageJsonl ? {stream_options: {include_usage: true}} : {}) },
        { signal: controller.signal }
      );

      requestAccepted = true;
      const parts: string[] = [];

      for await (const chunk of stream) {
        if (!gotFirstChunk) {
          gotFirstChunk = true;
          clearStallTimer();
          resolvedModel = chunk.model || resolvedModel;
          if (chunk.model && chunk.model !== this.model) {
            core.info(`LLM resolved model: ${chunk.model} (requested: ${this.model})`);
            await this.progress(`Routed to \`${chunk.model}\` — generating review…`);
          } else {
            core.info("OpenRouter stream started — provider accepted the request.");
            await this.progress("Provider accepted the request — generating review…");
          }
        }

        const delta = chunk.choices?.[0]?.delta?.content;
        if (typeof delta === "string" && delta) {
          parts.push(delta);
        }
        if (chunk.model) {
          resolvedModel = chunk.model;
        }
        if (chunk.id) callId = chunk.id;
        const reportedUsage = readLlmTokenUsage((chunk as typeof chunk & {usage?: unknown}).usage);
        if (reportedUsage) usage = reportedUsage;
      }

      finishLlmUsageAttempt(attempt, "completed", resolvedModel, callId, usage);
      return { content: parts.join(""), model: resolvedModel, callId, usage };
    } catch (error) {
      finishLlmUsageAttempt(attempt, !requestAccepted && rejectedProviderRequest(error) ? "rejected" : "failed", resolvedModel, callId, usage);
      clearStallTimer();
      if (!gotFirstChunk) {
        throw openRouterStallError(firstChunkMs);
      }
      throw error;
    }
  }

  private buildRequest(
    systemPrompt: string,
    userContent: string,
    jsonResponseMode: boolean,
    effortOverride?: ReasoningEffort
  ): OpenAI.Chat.Completions.ChatCompletionCreateParams {
    const request: OpenAI.Chat.Completions.ChatCompletionCreateParams = {
      model: this.model,
      ...(this.providerOptions.user ? {user: this.providerOptions.user} : {}),
      // Chat Completions metadata requires stored output. Keep review content
      // unstored; generic metadata remains in the local per-attempt receipts.
      store: false,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userContent },
      ],
    };

    if (this.maxOutputTokens) {
      request.max_tokens = this.maxOutputTokens;
    }

    const effectiveEffort = this.reasoningEffort ? (effortOverride ?? this.reasoningEffort) : undefined;
    if (effectiveEffort) {
      request.reasoning_effort = effectiveEffort;
    }

    if (jsonResponseMode) {
      request.response_format = { type: "json_object" };
    }

    if (this.routerModel) {
      // OpenRouter extension: try other providers when the first free route 404s.
      (request as OpenAI.Chat.Completions.ChatCompletionCreateParams & {
        provider?: { allow_fallbacks: boolean };
      }).provider = { allow_fallbacks: true };
    }

    return request;
  }

  private logResolvedModel(resolvedModel: string): void {
    if (resolvedModel && resolvedModel !== this.model) {
      core.info(`LLM resolved model: ${resolvedModel} (requested: ${this.model})`);
    } else {
      core.info(`LLM response model: ${resolvedModel}`);
    }
  }

  private extractMessageContent(response: OpenAI.Chat.Completions.ChatCompletion): string {
    const choice = response.choices?.[0];
    if (!choice) {
      core.warning("LLM response has no choices array.");
      return "";
    }

    const content = choice.message?.content;
    if (typeof content === "string" && content.trim()) {
      return content;
    }

    core.warning(
      `LLM choice has no text content (finish_reason=${choice.finish_reason || "unknown"}).`
    );
    return "";
  }
}

/** A definite client/rate-limit rejection supersedes the pre-dispatch marker. */
function rejectedProviderRequest(error: unknown): boolean {
  return error instanceof OpenAI.APIError && typeof error.status === "number" && [400, 401, 403, 404, 409, 422, 429].includes(error.status);
}
