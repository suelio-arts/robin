#!/usr/bin/env python3
"""One bounded, tool-free DeepSeek completion on Rolly's existing Deploy API key.

Same provider, model and key file as Rolly's OpenCode `deploy` provider, called
directly so the untrusted diff never reaches an agent harness with tools.
"""

import json
from pathlib import Path
import signal
import sys
import time
import urllib.error
import urllib.request

KEY = (Path("/Users/rolly") if sys.platform == "darwin" else Path.home()) / ".credentials/deploy-api-key"
URL = "https://api.deploy.com/api/v1/chat/completions"
MODEL = "deepseek-ai/deepseek-v4.1-flash-1214"
EFFORT = "high"
FALLBACK_EFFORT = "medium"
MAX_TOKENS = 32768


class CompletionError(Exception):
    pass


class NoRedirect(urllib.request.HTTPRedirectHandler):
    """urllib forwards Authorization across redirects; refuse them so the key stays with the API."""
    def redirect_request(self, *_):
        return None


OPENER = urllib.request.build_opener(NoRedirect)


def _reasoning_tokens(usage):
    if usage.get("reasoning_tokens") is not None:
        return usage["reasoning_tokens"]
    details = usage.get("completion_tokens_details") or {}
    return details.get("reasoning_tokens", 0)


def _diagnostic(result, choice, content, effort):
    usage = result.get("usage") or {}
    return (
        f"model={result.get('model')!r}, effort={effort}, "
        f"finish_reason={choice.get('finish_reason')!r}, "
        f"content_len={len(content)}, "
        f"completion_tokens={usage.get('completion_tokens', 0)}, "
        f"reasoning_tokens={_reasoning_tokens(usage)}"
    )


def _call(prompt, timeout, api_key, url, effort):
    body = {
        "model": MODEL,
        "reasoning_effort": effort,
        "max_tokens": MAX_TOKENS,
        "messages": [{"role": "user", "content": prompt}],
    }
    request = urllib.request.Request(url, json.dumps(body).encode(), {
        "Authorization": f"Bearer {api_key}", "Content-Type": "application/json"})
    try:
        with OPENER.open(request, timeout=timeout) as response:
            return json.load(response)
    except urllib.error.HTTPError as error:
        raise CompletionError(f"Deploy API returned HTTP {error.code}") from None
    except (urllib.error.URLError, TimeoutError) as error:
        raise CompletionError(f"Deploy API unreachable: {getattr(error, 'reason', error)}") from None


def complete(prompt, timeout, key=KEY, url=URL):
    if not 1 <= timeout <= 600:
        raise CompletionError("Completion timeout must be between 1 and 600 seconds")
    if not key.is_file() or key.stat().st_mode & 0o077:
        raise CompletionError("Rolly Deploy API key is missing or not private")
    api_key = key.read_text().strip()
    started = time.monotonic()
    deadline = started + timeout
    effort = EFFORT

    while True:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise CompletionError("Deploy API completion timed out before retry could start")
        result = _call(prompt, remaining, api_key, url, effort)
        choice = result["choices"][0]
        message = choice["message"]
        content = (message.get("content") or "").strip()
        finish_reason = choice.get("finish_reason")
        model_ok = result.get("model") == MODEL
        has_tool_calls = bool(message.get("tool_calls"))
        if model_ok and not has_tool_calls and finish_reason == "stop" and content:
            usage = result.get("usage") or {}
            cached = (usage.get("prompt_tokens_details") or {}).get("cached_tokens", 0)
            return {
                "content": content,
                "model": "deepseek-v4.1-flash-deploy",
                "callId": result["id"],
                "provenance": {"provider": "deploy", "auth": "api", "model": MODEL, "effort": effort},
                "usage": {
                    "inputTokens": usage.get("prompt_tokens", 0),
                    "cachedInputTokens": cached,
                    "outputTokens": usage.get("completion_tokens", 0),
                    "reasoningOutputTokens": _reasoning_tokens(usage),
                },
                "durationMs": round((time.monotonic() - started) * 1000),
            }
        exhausted = model_ok and not has_tool_calls and (finish_reason == "length" or not content)
        if exhausted and effort == EFFORT and (deadline - time.monotonic()) >= 1:
            effort = FALLBACK_EFFORT
            continue
        raise CompletionError(
            "Deploy API did not finish a nonempty text completion from the requested model "
            f"({_diagnostic(result, choice, content, effort)})"
        )


def main():
    prompt_file, seconds = sys.argv[1:]
    print(json.dumps(complete(Path(prompt_file).resolve(strict=True).read_text(), int(seconds))))


def cancel(_signal, _frame):
    raise CompletionError("Completion cancelled")


if __name__ == "__main__":
    signal.signal(signal.SIGTERM, cancel)
    signal.signal(signal.SIGINT, cancel)
    try:
        main()
    except (CompletionError, OSError, ValueError, KeyError, IndexError) as error:
        print(f"Robin Deploy completion failed: {error}", file=sys.stderr)
        sys.exit(1)
