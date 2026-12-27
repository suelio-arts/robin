import { execFile } from "child_process";
import { existsSync } from "fs";
import { mkdir, writeFile } from "fs/promises";
import { dirname, join } from "path";
import { homedir } from "os";
const EXPECTED_HOME = process.platform === "darwin" ? "/Users/rolly" : homedir();

jest.mock("child_process", () => ({ execFile: jest.fn() }));

import { CompletionLengthError, isCompletionLengthError, LLMClient, LOCAL_AGENT_COMPLETION_CONTRACT } from "./llm-client";
import { statusLine } from "./status";
import { SubscriptionLimitError } from "./subscription-limit";

type Callback = (error: Error | null, stdout: string, stderr: string) => void;
const mock = execFile as unknown as jest.Mock;

/** A fake `darma t3 run`: writes its run folder under the given TMPDIR like darma does. */
function fakeDarma(meta: Record<string, unknown>, events?: object[]) {
  const runs: string[] = [];
  mock.mockReset();
  mock.mockImplementation((_file: string, _args: string[], options: {env: {TMPDIR: string}}, callback: Callback) => {
    const run = join(options.env.TMPDIR, "darma-t3-run-1");
    const result = join(run, "result.md");
    runs.push(run);
    void (async () => {
      await mkdir(run);
      await writeFile(result, "clean");
      const eventsPath = events ? `${result}.events.jsonl` : undefined;
      if (eventsPath) await writeFile(eventsPath, events!.map((e) => JSON.stringify(e)).join("\n") + "\n");
      await writeFile(`${result}.meta.json`, JSON.stringify({...meta, ...(eventsPath ? {events: eventsPath} : {})}));
      callback(null, JSON.stringify({result}), "");
    })();
  });
  return runs;
}

describe("LLMClient", () => {
  it.each([
    ["opus-5-6-low-subscription", "claude", "quota", "quota exhausted"],
    ["sol-6.2-medium-subscription", "codex", "quota", "quota exhausted"],
    ["gemini-4-carbon-medium-subscription", "antigravity", "rate-limit", "rate limit reached"],
  ])("reports %s limits explicitly with no automatic retry", async (model, provider, kind, detail) => {
    mock.mockReset();
    mock.mockImplementation((_file, _args, _options, callback: Callback) =>
      callback(new Error("failed"), "", `SUBSCRIPTION_LIMIT:${provider}:${kind}\n`));
    const client = new LLMClient("rolly-agent", "", model);
    const result = client.chatCompletion("system", "user");
    await expect(result).rejects.toBeInstanceOf(SubscriptionLimitError);
    await expect(result).rejects.toThrow(`${provider} subscription ${detail}`);
    await expect(result).rejects.toThrow("re-request with /robin");
    expect(mock).toHaveBeenCalledTimes(1);
    expect(client.calls).toEqual([expect.objectContaining({failed: true, inFlight: 1})]);
  });

  it("reports the actual subscription deadline without command paths or prompt data", async () => {
    mock.mockReset();
    mock.mockImplementation((_file, _args, _options, callback: Callback) =>
      callback(new Error("Command failed: private prompt path"), "",
        "darma: codex run failed; logs in /private/run: timed out\n"));
    const client = new LLMClient("rolly-agent", "", "sol-6.2-medium-subscription", undefined, 180000);
    await expect(client.chatCompletion("system", "user")).rejects.toThrow(
      "Subscription model call timed out after 180 seconds.");
    expect(statusLine.failed("a".repeat(40), "Subscription model call timed out after 180 seconds.")).toContain("180 seconds. Comment `/robin` to retry.");
    expect(mock).toHaveBeenCalledTimes(1);
    expect(existsSync(mock.mock.calls[0][2].env.TMPDIR)).toBe(false);
  });

  const claudeEvents = [
    {type: "system", subtype: "init"},
    {type: "assistant", message: {usage: {input_tokens: 1, output_tokens: 1}}},
    {type: "rate_limit_event", rate_limit_info: {status: "allowed", isUsingOverage: false}},
    {type: "result", usage: {input_tokens: 10, cache_read_input_tokens: 90, cache_creation_input_tokens: 20, output_tokens: 5}},
  ];
  const codexEvents = [{type: "turn.completed", usage: {input_tokens: 100, cached_input_tokens: 40, output_tokens: 20, reasoning_output_tokens: 5}}];
  it.each([
    ["astra-6.3-low-subscription", "codex", "codex", "gpt-6.3-astra", "low", codexEvents,
      {inputTokens: 100, cachedInputTokens: 40, outputTokens: 20, reasoningOutputTokens: 5, durationMs: 1500}],
    ["astra-6.3-medium-subscription", "codex", "codex", "gpt-6.3-astra", "medium", codexEvents,
      {inputTokens: 100, cachedInputTokens: 40, outputTokens: 20, reasoningOutputTokens: 5, durationMs: 1500}],
    ["astra-6.3-high-subscription", "codex", "codex", "gpt-6.3-astra", "high", codexEvents,
      {inputTokens: 100, cachedInputTokens: 40, outputTokens: 20, reasoningOutputTokens: 5, durationMs: 1500}],
    ["astra-6.3-personal-medium-subscription", "codex-personal", "codex", "gpt-6.3-astra", "medium", codexEvents,
      {inputTokens: 100, cachedInputTokens: 40, outputTokens: 20, reasoningOutputTokens: 5, durationMs: 1500}],
    ["opus-5-6-low-subscription", "claudeAgent", "claude", "claude-opus-5-6", "low", claudeEvents,
      {inputTokens: 120, cachedInputTokens: 90, outputTokens: 5, reasoningOutputTokens: 0, durationMs: 1500}],
    ["sol-6.2-medium-subscription", "codex", "codex", "gpt-6.2-sol", "medium", codexEvents,
      {inputTokens: 100, cachedInputTokens: 40, outputTokens: 20, reasoningOutputTokens: 5, durationMs: 1500}],
    ["luna-6-personal-high-subscription", "codex-personal", "codex", "gpt-6-luna", "high", codexEvents,
      {inputTokens: 100, cachedInputTokens: 40, outputTokens: 20, reasoningOutputTokens: 5, durationMs: 1500}],
    ["gemini-4-carbon-medium-subscription", "antigravity", "antigravity", "gemini-4-carbon", "medium", undefined, undefined],
  ])("runs %s through darma t3 run on the T3 %s account", async (model, instance, provider, slug, effort, events, usage) => {
    const provenance = {provider, auth: "subscription", model: slug, effort};
    const runs = fakeDarma({session: "call-1", instance, duration_seconds: 1.5, ...provenance}, events);
    const client = new LLMClient("rolly-agent", "", model);
    const response = await client.chatCompletion("system", "untrusted PR evidence");
    expect(response).toEqual({content: "clean", model, callId: "call-1", provenance, ...(usage ? {usage} : {})});
    expect(mock).toHaveBeenCalledTimes(1);
    const [file, args, options] = mock.mock.calls[0];
    expect(file).toBe(`${EXPECTED_HOME}/.local/bin/darma`);
    const root = options.env.TMPDIR as string;
    expect(args).toEqual(["t3", "run", "--instance", instance, "--model", slug,
      "--effort", effort, "--prompt", join(root, "prompt.md"), "--workdir", join(root, "context"), "--timeout", expect.stringMatching(/^\d+$/)]);
    expect(options.env).toEqual({HOME: EXPECTED_HOME, PATH: `${EXPECTED_HOME}/.local/bin:/usr/bin:/bin`, TMPDIR: root});
    expect(dirname(runs[0])).toBe(root);
    expect(existsSync(root)).toBe(false);
    expect(client.getMetrics().calls).toBe(1);
  });

  it("rejects a darma receipt for another seat, instance, or auth route without falling back", async () => {
    for (const meta of [
      {session: "s", provider: "antigravity", auth: "api", model: "gemini-4-carbon", effort: "medium"},
      {session: "s", provider: "antigravity", auth: "subscription", model: "gemini-4-carbon", effort: "high"},
      {provider: "antigravity", auth: "subscription", model: "gemini-4-carbon", effort: "medium"},
    ]) {
      fakeDarma(meta);
      await expect(new LLMClient("rolly-agent", "", "gemini-4-carbon-medium-subscription").chatCompletion("system", "user"))
        .rejects.toThrow("Invalid subscription completion receipt");
      expect(mock).toHaveBeenCalledTimes(1);
    }
    fakeDarma({session: "s", instance: "codex", provider: "codex", auth: "subscription", model: "gpt-6-luna", effort: "high"}, codexEvents);
    await expect(new LLMClient("rolly-agent", "", "luna-6-personal-high-subscription").chatCompletion("system", "user"))
      .rejects.toThrow("Invalid subscription completion receipt");
  });

  it("runs the DeepSeek fallback seat on the Deploy API with an API-billed receipt", async () => {
    const result = {content: "clean", model: "deepseek-v4.1-flash-deploy", callId: "deploy-call",
      provenance: {provider: "deploy", auth: "api", model: "deepseek-ai/deepseek-v4.1-flash-1214", effort: "high"},
      usage: {inputTokens: 10, cachedInputTokens: 0, outputTokens: 3, reasoningOutputTokens: 2}};
    mock.mockReset();
    mock.mockImplementation((_file, _args, _options, callback: Callback) => callback(null, JSON.stringify(result), ""));
    const client = new LLMClient("rolly-agent", "", result.model);
    expect(await client.chatCompletion("system", "untrusted PR evidence")).toEqual(result);
    expect(mock.mock.calls[0][0]).toBe("/usr/bin/python3");
    expect(mock.mock.calls[0][1][0]).toBe(join(__dirname, "../scripts", "deploy-completion.py"));
    expect(mock.mock.calls[0][2].env).toEqual({HOME: EXPECTED_HOME, PATH: "/usr/bin:/bin"});
    expect(client.getMetrics()).toEqual(expect.objectContaining({calls: 1, inputTokens: 10, outputTokens: 3}));
    for (const badProvenance of [
      {...result.provenance, auth: "subscription"},
      {...result.provenance, effort: "medium"},
      {...result.provenance, effort: "low"},
    ]) {
      mock.mockImplementation((_file, _args, _options, callback: Callback) => callback(null, JSON.stringify({...result,
        provenance: badProvenance}), ""));
      await expect(client.chatCompletion("system", "user")).rejects.toThrow("Invalid native completion receipt");
    }
  });

  it("surfaces the clean Deploy stderr reason instead of raw command or temp prompt paths", async () => {
    const cleanReason = "Robin Deploy completion failed: Deploy API did not finish a nonempty text completion from the requested model (model='deepseek-ai/deepseek-v4.1-flash-1214', effort=high, finish_reason='length', content_len=0, completion_tokens=32768, reasoning_tokens=16384)";
    mock.mockReset();
    mock.mockImplementation((_file, _args, _options, callback: Callback) =>
      callback(
        new Error("Command failed: /usr/bin/python3 /home/rolly/scripts/deploy-completion.py /tmp/robin-agent-abc/prompt.md 180\n" + cleanReason),
        "",
        `${cleanReason}\n`
      ));
    const client = new LLMClient("rolly-agent", "", "deepseek-v4.1-flash-deploy", undefined, 180000);
    await expect(client.chatCompletion("system", "user")).rejects.toThrow(cleanReason);
    try {
      await client.chatCompletion("system", "user");
    } catch (error) {
      const msg = (error as Error).message;
      expect(msg).toBe(cleanReason);
      expect(msg).not.toContain("Command failed:");
      expect(msg).not.toContain("prompt.md");
    }

    mock.mockImplementation((_file, _args, _options, callback: Callback) =>
      callback(
        Object.assign(new Error("Command failed: /usr/bin/python3 .../prompt.md 180"), {killed: true, signal: "SIGTERM"}),
        "",
        "Robin Deploy completion failed: Completion cancelled\n"
      ));
    await expect(client.chatCompletion("system", "user")).rejects.toThrow(
      "Robin Deploy completion failed: timed out after 180 seconds."
    );

    mock.mockImplementation((_file, _args, _options, callback: Callback) =>
      callback(new Error("Command failed: /usr/bin/python3 /tmp/robin-agent-xyz/prompt.md 180"), "", "Traceback: secret\n"));
    await expect(client.chatCompletion("system", "user")).rejects.toThrow(
      "Robin Deploy completion failed: unexpected completion script error."
    );
  });

  it("identifies Deploy completion length failures as CompletionLengthError", async () => {
    const lengthReason = "Robin Deploy completion failed: Deploy API did not finish a nonempty text completion from the requested model (model='deepseek-ai/deepseek-v4.1-flash-1214', effort=high, finish_reason='length', content_len=71272, completion_tokens=32768, reasoning_tokens=16384)";
    const doubleQuotedReason = lengthReason.replace("finish_reason='length'", 'finish_reason="length"');
    const stopReason = lengthReason.replace("finish_reason='length'", "finish_reason='stop'");
    mock.mockReset();
    mock.mockImplementation((_file, _args, _options, callback: Callback) =>
      callback(new Error("failed"), "", `${lengthReason}\n`));
    const client = new LLMClient("rolly-agent", "", "deepseek-v4.1-flash-deploy");
    await expect(client.chatCompletion("system", "user")).rejects.toBeInstanceOf(CompletionLengthError);
    try {
      await client.chatCompletion("system", "user");
    } catch (error) {
      expect(isCompletionLengthError(error)).toBe(true);
      expect((error as Error).name).toBe("CompletionLengthError");
      expect((error as Error).message).toBe(lengthReason);
    }

    mock.mockImplementation((_file, _args, _options, callback: Callback) =>
      callback(new Error("failed"), "", `${doubleQuotedReason}\n`));
    await expect(client.chatCompletion("system", "user")).rejects.toBeInstanceOf(CompletionLengthError);

    mock.mockImplementation((_file, _args, _options, callback: Callback) =>
      callback(new Error("failed"), "", `${stopReason}\n`));
    await expect(client.chatCompletion("system", "user")).rejects.not.toBeInstanceOf(CompletionLengthError);
    try {
      await client.chatCompletion("system", "user");
    } catch (error) {
      expect(isCompletionLengthError(error)).toBe(false);
      expect((error as Error).message).toBe(stopReason);
    }
    expect(isCompletionLengthError(new Error(lengthReason))).toBe(false);
    expect(isCompletionLengthError(undefined)).toBe(false);
  });

  it("confines local agents to the supplied completion evidence", () => {
    expect(LOCAL_AGENT_COMPLETION_CONTRACT).toContain("Do not call tools");
    expect(LOCAL_AGENT_COMPLETION_CONTRACT).toContain("only the evidence supplied");
  });

  it("passes explicit reasoning effort to compatible providers", () => {
    const client = new LLMClient(
      "https://api.openai.com/v1",
      "test-key",
      "gpt-6-luna",
      undefined,
      undefined,
      undefined,
      undefined,
      "low"
    );

    const request = (client as any).buildRequest("system", "user", true);
    expect(request.reasoning_effort).toBe("low");
  });


  it("accepts only known subscription families at low, medium or high effort", () => {
    for (const family of ["astra-6.3", "astra-6.3-personal", "sol-6.2", "luna-6", "luna-6-personal", "opus-5-6", "sonnet-5-6", "gemini-4-carbon"]) {
      for (const effort of ["low", "medium", "high"]) {
        expect(() => new LLMClient("rolly-agent", "", `${family}-${effort}-subscription`)).not.toThrow();
      }
    }
    for (const model of ["opus-5-high-subscription", "opus-5-5-low-subscription", "sonnet-5-5-low-subscription",
      "luna-5-6-low-subscription", "sol-6-low-subscription",
      "sol-6.2-xhigh-subscription", "gpt-6.2-sol", "sol-6.1-medium-subscription"]) {
      expect(() => new LLMClient("rolly-agent", "", model)).toThrow("Unsupported Robin local agent");
    }
  });
});
