# codex-provider

Use your ChatGPT subscription (the same sign-in the Codex app uses) as a provider for agent-sh's built-in agent, `ash`. It works under both `agent-sh` and `ashi`, and ash keeps its own tools and extensions. No OpenAI API key is needed.

## Setup

Built in: there's nothing to install. Sign in with `agent-sh auth login codex`
(or run `agent-sh auth login` and choose `codex`), then make it the default
provider in `~/.agent-sh/settings.json`:

```json
{ "defaultProvider": "codex" }
```

To turn it off, add `"codex-provider"` to `disabledBuiltins`.

## Use

The CLI opens browser sign-in by default locally and uses device sign-in by
default over SSH. Pass `--browser` or `--device` to `agent-sh auth login codex`
to bypass the prompt. Check or clear the shared credentials with
`agent-sh auth list` and `agent-sh auth logout codex`. The slash commands below
remain available and use the same credential store.

```
/codex-login      # opens the browser; sign in with your ChatGPT account
/codex-status     # account, plan, token expiry, models
/model <id>       # e.g. /model gpt-5.5
/thinking high    # maps to Codex reasoning effort (off = server default)
/codex-logout
```

For SSH or a headless machine, `/codex-login --device` also starts device
sign-in. Open the displayed link in a trusted browser and enter the one-time
code within 15 minutes. Keep the terminal session open until sign-in completes.
Never share the code. The machine running agent-sh stores the tokens. No
browser or callback port is needed on that machine.

If device login is disabled, check your ChatGPT security settings or ask your workspace administrator about [device code authentication](https://developers.openai.com/codex/auth/). Starting another login cancels a pending attempt. `/codex-logout` also clears saved credentials.

If port 1455 is busy (for example, another sign-in is open), finish signing in in the browser. Then copy the final URL from the address bar and run `/codex-login <url>`.

## Multiple accounts

Your existing sign-in is the `default` profile. Give each additional account a distinct name. Use up to 64 lowercase letters, digits, hyphens or underscores, starting with a letter or digit.

```bash
agent-sh auth login codex --profile work
agent-sh auth login codex --profile personal --device
agent-sh auth list
agent-sh auth use codex work
agent-sh --provider codex --profile personal
agent-sh auth logout codex --profile personal
```

A successful CLI login selects that profile for new sessions. `auth list` marks the selection with `*`. Without a name, CLI login and logout target the selected profile. Logging out leaves it signed out until you sign in again or select another profile. You can renew the same account, but signing a different account into an occupied profile requires logging out of that profile first.

Running sessions keep their profile when another terminal changes the selection. Use `--profile` to override it for a single launch, including `agent-sh run`. Inside ash, `/codex-status` shows the current profile and `/codex-switch` lists available profiles. `/codex-switch work` changes this session only. Requests already in flight finish on their original account.

**Profiles share history, settings and extensions.** Switching within a conversation can send earlier messages to the new account. Start a fresh session when moving between organizations. Use separate `AGENT_SH_HOME` directories if you also need separate histories and settings.

The default credentials stay in `codex-provider/auth.json`. Each additional profile has its own `codex-provider/profiles/<name>.json` and refresh lock. Only the selected name is stored in `codex-provider/active.json`.

## How it works

```
ash (OpenAI SDK, Chat Completions)
  → 127.0.0.1:<random>/v1/chat/completions   (per-process secret as the API key)
  → chatgpt.com/backend-api/codex/responses  (Responses API, ChatGPT OAuth bearer)
```

- **Translation** (`translate.ts`): converts chat messages, tools and images to a Responses `input`. The Responses SSE stream comes back as chat chunks: content, `reasoning` for the thinking display, tool calls and usage (including cached tokens).
- **Reasoning continuity**: requests use `store: false`. Each encrypted reasoning item comes back to ash as a `reasoning_details` entry. ash echoes it on the next turn because the models are registered with `echoReasoning: true`, and the proxy converts it back into a reasoning input item. That way the model keeps its reasoning across tool calls.
- **Auth** (`auth.ts`): the same PKCE flow as the Codex CLI. Tokens are stored per profile (mode 0600) and refreshed shortly before they expire. Refresh tokens rotate, so refreshes take a lock file and re-read the store, which lets several agent-sh processes share one sign-in. On an upstream 401, the proxy refreshes once and retries.
- **Models** (`models.ts`): the list comes from the Codex client's `~/.codex/models_cache.json` when it exists. Otherwise it falls back to a static list.

codex-provider signs in on its own. It never reads or refreshes the Codex app's `~/.codex/auth.json`, so it can't sign the Codex app out.

## Settings

Under `"codex-provider"` in `~/.agent-sh/settings.json`, all optional:

| Key | Default | Meaning |
|---|---|---|
| `providerId` | `"codex"` | Provider id used by `/model`, `defaultProvider` and `--provider` |
| `models` | from the Codex cache | Explicit model id list |
| `upstreamURL` | `https://chatgpt.com/backend-api/codex/responses` | Codex endpoint |
| `originator` | `"agent-sh"` | `originator` sent on sign-in and requests |
| `credentialsTimeoutMs` | `120000` | Maximum time waiting for sign-in/token refresh |
| `headersTimeoutMs` | `600000` | Maximum upstream upload and response-header wait, per attempt |
| `idleTimeoutMs` | `1800000` | Maximum gap between upstream stream bytes |

Streaming requests acknowledge the local SDK before uploading to Codex and send
invisible keepalives while waiting. This matters for conversations with multiple
images: the header wait includes uploading the whole request, which can exceed
two minutes on a slow connection. Keepalives do not reset upstream deadlines.
When a deadline expires, the caller receives an error without SDK-level retries
that would silently re-upload the same images. User cancellation closes the
upstream request immediately. The limits above must be positive milliseconds.

## Developer messages in the local proxy

By default, the proxy combines leading `system` and `developer` messages into
Responses `instructions`. Set `codex_input: true` on any nonempty `developer`
message to start `input` there. [OpenAI's prompt caching guide](https://developers.openai.com/api/docs/guides/prompt-caching)
recommends putting reusable instructions at the start of `input`: on GPT-6.2
and later, top-level `instructions` follow `input` and are not cached.

```json
[
  { "role": "system", "content": "Rules for this request" },
  { "role": "developer", "content": "Reusable project rules", "codex_input": true },
  { "role": "user", "content": "Question" }
]
```

To put all the rules in `input`, start with the flagged `developer` message.
The proxy then sends `instructions: ""`. Empty messages are ignored, later
messages stay in order, and the flag itself is never sent to Codex.

## Caveats

- The Codex backend is not a documented public API. It can change without notice, and codex-provider may need updates when it does.
- Usage counts against your ChatGPT plan's Codex limits. When you hit a limit, the error message says when it resets.

## Tests

```bash
node --import tsx --test tests/agent/extensions/codex-provider/*.test.ts
```
