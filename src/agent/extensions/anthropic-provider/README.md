# anthropic-provider

Claude as a provider for `ash`, over Anthropic's native [Messages API](https://platform.claude.com/docs/en/api/overview) rather than its [OpenAI compatibility layer](https://platform.claude.com/docs/en/cli-sdks-libraries/libraries/openai-sdk). The compatibility layer is meant for testing: it doesn't support prompt caching, ignores `reasoning_effort` and `strict`, and returns no thinking.

## Setup

Built in. Set `ANTHROPIC_API_KEY` or run `agent-sh auth login anthropic`, then:

```bash
agent-sh --provider anthropic        # defaults to claude-sonnet-5-5
```

```
/model claude-opus-5-5@anthropic
/thinking xhigh                      # low | medium | high | xhigh | max
```

To turn it off, add `"anthropic-provider"` to `disabledBuiltins`.

## How it works

```
ash (OpenAI SDK, Chat Completions)
  → 127.0.0.1:<random>/v1/chat/completions   (per-process secret as the API key)
  → api.anthropic.com/v1/messages            (@anthropic-ai/sdk, streaming)
```

The proxy opens only when a key is present at startup.

- **Prompt caching**: each request carries up to three `cache_control` breakpoints: one on the stable prefix (tools and system prompt), one on the previous user turn, and one on the newest block. Cache reads are reported to ash as `prompt_tokens_details.cached_tokens`.
- **Thinking**: Claude 4.6+ and 5.x models get `thinking: {type: "adaptive", display: "summarized"}`. The summaries stream to ash's thinking display. `/thinking` maps to `output_config.effort`. Non-streaming fast paths, such as command suggestions, default to `low` effort.
- **Preserved thinking**: thinking-block signatures depend on block order. So the proxy returns each assistant turn's original content blocks (thinking, text, tool_use) as a `reasoning_details` entry, ash echoes it (`echoReasoning: true`), and the proxy replays it verbatim. If ash has since changed that turn, the turn is rebuilt from text and tool calls. Requests set `thinking.block_binding.prefix_mismatch_behavior: "drop_block"`, so any thinking invalidated by a history edit (compaction, a per-turn context wrapper) is dropped rather than failing the request with a 400.
- **Errors**: upstream statuses pass through. 408/409/429/5xx/529 and connection errors are marked retryable until output has started, and ash retries them. The SDK's own retries are off.
- **Refusals**: `stop_reason: "refusal"` adds a visible note naming the category and ends with `finish_reason: "content_filter"`.

## Settings

Under `"anthropic-provider"` in `~/.agent-sh/settings.json`, all optional:

| Key | Default | Meaning |
|---|---|---|
| `providerId` | `"anthropic"` | Provider id used by `/model`, `defaultProvider` and `--provider` |
| `models` | Sonnet 5.5, Opus 5.5, Haiku 5.5 | Model id list; the first is the default |
| `cacheTtl` | `"5m"` | `"1h"` keeps the cache across longer pauses; cache writes then cost 2x input instead of 1.25x |
| `fastPathEffort` | `"low"` | Effort for non-streaming requests that set none |
| `baseURL` | `ANTHROPIC_BASE_URL`, else api.anthropic.com | Messages API endpoint |

## Caveats

- Extensions that register a per-turn context producer, such as `tmux-pane` and `subagents`, rewrite ash's trailing message on every request. That costs one turn of cache reuse per request, and the thinking replayed after that message is dropped.
- Server-side refusal fallbacks (`fallbacks`), PDFs and documents, citations, server tools, and server-side compaction aren't wired up yet.

## Tests

```bash
node --import tsx --test tests/agent/extensions/anthropic-provider/*.test.ts
```
