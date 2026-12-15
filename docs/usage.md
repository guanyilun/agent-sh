# Usage Guide

## Running agent-sh

The simplest way to run agent-sh — just provide an API key:

```bash
# DeepSeek is a built-in provider — set the key and go (defaults to deepseek-v4-flash)
DEEPSEEK_API_KEY="your-key" agent-sh

# Any OpenAI-compatible endpoint via CLI flags (e.g. a local Ollama server)
agent-sh --api-key "your-key" --base-url http://localhost:11434/v1 --model gemma4

# Using npx
DEEPSEEK_API_KEY="your-key" npx agent-sh --model deepseek-v4-flash
```

Environment variables `OPENAI_API_KEY` and `OPENAI_BASE_URL` are supported as alternatives to CLI flags.

### Other Options

```bash
# Use a different shell
agent-sh --shell /bin/zsh

# Launch a non-default agent backend (per-session override; doesn't touch settings)
agent-sh --backend pi

# Development mode (no build step)
npm run dev

# Debug mode
DEBUG=1 DEEPSEEK_API_KEY="$KEY" agent-sh
```

### Run files

`agent-sh run <file> [args...]` runs a workflow file, in TypeScript, JavaScript or Python (see the subagents extension's `WORKFLOWS.md`), directly: no shell, no TUI, and no main-agent turn, just the file's script. Progress goes to stderr, the result to stdout. Exit codes: 0 done, 1 the workflow failed or hit its deadline, 2 the run refused to start (including bad arguments), 130 interrupted.

- `--resume [run id]` continues a failed or interrupted run (this file's latest, without an id), reusing finished subagent results. With no arguments it repeats the earlier run's.
- `--help` lists the file's own arguments (`export const args`), which it takes as `--flags`.
- `--dry-run` walks the script with placeholder answers and no model calls (no API key needed), printing each call.
- agent-sh's own options (`--model`, `--provider`, `-e`) work as usual; put the file's arguments after `--` if a name clashes.

The file can declare the setup it needs, so one file describes the whole run:

```ts
export const config = {
  agents: "./agents",            // extra agent definitions, relative to this file
  concurrency: 6, maxRuns: 200, maxIterations: 60,
  budgetTokens: 5_000_000,       // cap on subagent tokens
  hours: 3,                      // the run stops at this deadline
};

export default async ({ run, all, args, log, budget }) => { /* ... */ };
```

`model`, `provider` and `hours` are read by `agent-sh run` itself and the rest by the subagents extension; other extensions can add sections of their own, such as `sandbox` from the [sandbox extension](../examples/extensions/sandbox/README.md), which limits what agents may write and read and restarts the run inside an OS sandbox. The run fails closed: a key that nothing handles (a misspelled limit, or a section whose extension isn't loaded), or a requirement an extension can't meet, stops the run before any model call.

### Headless mode

`-p` runs one prompt without the shell or TUI, prints the reply to stdout, and exits (1 on an agent error). Piped stdin is appended to the prompt; pass `--no-stdin` when stdin is piped but not meant for the agent (e.g. under a supervisor that keeps it open). Use `--print=<text>` for a prompt that starts with `-`. A reader that closes the pipe early (`| head`) ends the run cleanly. If an extension still has background work when the turn ends (e.g. a background subagent), `-p` waits for it, including any turn its result starts, and `done.response` is the last turn's reply. Tool calls are listed on stderr, so stdout stays clean for piping. Tools run without confirmation.

```bash
agent-sh -p "summarize the README"
git diff | agent-sh -p "review this diff"
agent-sh -p "list the tests" --output json   # one JSON event per line
```

`--output json` emits `text`, `thinking`, `tool_start` (`name`, `args`), `tool_output` (streamed `chunk`), `tool_end` (`exitCode`, `output`), `usage`, `notice`, `error`, and a final `done` event (`exitCode`, `response`). Extensions load as usual (`-e` works); ones that need the shell are skipped.

### Subcommands

```bash
agent-sh init                   # scaffold ~/.agent-sh/ (settings.json + settings.example.json, extensions/ dir)
agent-sh install <name>         # install a bundled extension (e.g. agent-sh install pi-bridge)
agent-sh install ./path/to/ext  # install from a local path
agent-sh uninstall <name>       # remove an installed extension
agent-sh list                   # show extensions discovered from ~/.agent-sh/extensions/ and settings.json
agent-sh auth login [provider]  # store an API key or sign in to Codex; prompts for a provider if omitted
agent-sh auth logout <provider> # remove a stored key or Codex sign-in
agent-sh auth list              # show configured providers and their auth status
```

API keys stored via `auth` live in `~/.agent-sh/keys.json` (chmod 0600). Resolution order when launching is `settings.json` → `keys.json` → env var, so explicit configuration always wins over the auth store.

Any provider you declare under `providers` in `settings.json` is also accepted by `auth login <id>`. This lets you keep custom endpoints in version control (id, baseURL, model list) while the key stays in `keys.json` out of the committable file:

```json
{
  "providers": {
    "my-llama": {
      "baseURL": "http://localhost:8000/v1",
      "defaultModel": "gemma4",
      "models": ["gemma4"]
    }
  }
}
```

```bash
agent-sh auth login my-llama   # prompts for the key, saves to keys.json
```

`auth login <id>` also accepts ids it doesn't recognize (with a warning). This lets extensions that register their own provider at runtime tell users to run `agent-sh auth login <their-id>` — the key sits in `keys.json` until the extension loads and claims it. Such entries appear in `auth list` tagged `unattached`.

`install` accepts a bundled-extension name (see `agent-sh install` with no argument for the list), a `file:`/`./`/absolute path, or — once implemented — `npm:<pkg>` and `github:<user>/<repo>` specs.

## Updating

To pick up the latest changes, re-run the install command — npm replaces the global install in place. No uninstall step needed.

```bash
npm install -g agent-sh@latest             # latest npm release (recommended)
```

For unreleased changes on `main`, use the clone-and-link flow from the [Quick Start](../README.md#quick-start) — `npm install -g github:...` builds on your machine and can fail if the TypeScript toolchain doesn't extract cleanly.

## Provider Examples

agent-sh works with any OpenAI-compatible API. Here are common configurations:

### DeepSeek

```bash
export DEEPSEEK_API_KEY="sk-..."
agent-sh   # defaults to deepseek-v4-flash
```

### Anthropic

Set `ANTHROPIC_API_KEY` in your environment or run `agent-sh auth login anthropic`. No `settings.json` provider block is required.

```bash
agent-sh --provider anthropic  # defaults to claude-sonnet-5-5
```

The built-in catalog also includes `claude-opus-5-5` and `claude-haiku-5-5`. All three have a [1M-token context window](https://platform.claude.com/docs/en/build-with-claude/context-windows). In a running session, use `/model claude-haiku-5-5@anthropic` to switch.

Requests go to Anthropic's native Messages API through the built-in [anthropic-provider](../src/agent/extensions/anthropic-provider/README.md), with prompt caching, adaptive thinking (`/thinking` sets the effort) and summarized thinking in the display.

### OpenAI

```bash
export OPENAI_API_KEY="sk-..."
agent-sh --model gpt-5.4
# or: agent-sh --model gpt-5.4-mini
```

### Ollama (Local)

```bash
# No API key needed — Ollama doesn't require authentication
agent-sh --api-key dummy --base-url http://localhost:11434/v1 --model gemma4
```

### ChatGPT (Codex subscription)

Sign in from the command line with `agent-sh auth login codex`, or run
`agent-sh auth login` and choose `codex`. Browser sign-in is the default on a
local machine. Device sign-in is the default over SSH. Pass `--browser` or
`--device` to bypass that choice. `agent-sh auth list` shows the Codex status.
`agent-sh auth logout codex` clears the sign-in.

For [multiple accounts](../src/agent/extensions/codex-provider/README.md#multiple-accounts), sign in with `agent-sh auth login codex --profile work`. Use `agent-sh auth use codex work` for new sessions or `agent-sh --provider codex --profile work` for one launch. Each session keeps its selection. Switching with `/codex-switch work` retains conversation history, so start a fresh session when changing organizations.

These commands share credentials with the in-session slash commands, which
remain available:

```
/codex-login      # sign in with your ChatGPT account in the browser
/model gpt-5.5
```

Over SSH or on a headless machine, `/codex-login --device` starts device sign-in.
Open the displayed link on another device and enter the one-time code.

Built in, no API key needed: requests go through your ChatGPT plan's Codex limits. Set `"defaultProvider": "codex"` to make it the default. See [codex-provider](../src/agent/extensions/codex-provider/README.md) for how it works and its settings.

### OpenRouter

```bash
agent-sh --api-key "$OPENROUTER_KEY" \
  --base-url https://openrouter.ai/api/v1 \
  --model deepseek/deepseek-v4-flash
```

### Together AI

```bash
agent-sh --api-key "$TOGETHER_KEY" \
  --base-url https://api.together.xyz/v1 \
  --model deepseek-ai/DeepSeek-V3
```

### Groq

```bash
agent-sh --api-key "$GROQ_KEY" \
  --base-url https://api.groq.com/openai/v1 \
  --model deepseek-r1-distill-llama-70b
```

### LM Studio

```bash
agent-sh --api-key dummy \
  --base-url http://localhost:1234/v1 \
  --model mimo
```

### vLLM

```bash
agent-sh --api-key dummy \
  --base-url http://localhost:8000/v1 \
  --model deepseek-v4-flash
```

## Using agent-sh as Your Default Shell

Add to the end of your `~/.zshrc` or `~/.bashrc`:

```bash
if [[ -z "$AGENT_SH" && $- == *i* && -t 0 ]]; then
  exec agent-sh   # uses DEEPSEEK_API_KEY from your env (deepseek-v4-flash)
fi
```

The `AGENT_SH` guard prevents infinite recursion. The checks ensure it only launches for interactive terminal sessions.

## Configuration

agent-sh stores settings and query history in `~/.agent-sh/`. Configure via `~/.agent-sh/settings.json` — all fields are optional with sensible defaults.

### Provider Profiles

Instead of passing `--api-key` and `--base-url` every time, define named providers in settings.json:

```json
{
  "defaultProvider": "deepseek",
  "providers": {
    "deepseek": {
      "apiKey": "$DEEPSEEK_API_KEY",
      "defaultModel": "deepseek-v4-flash",
      "models": ["deepseek-v4-flash", "deepseek-v4-pro"]
    },
    "ollama": {
      "apiKey": "not-needed",
      "baseURL": "http://localhost:11434/v1",
      "defaultModel": "gemma4",
      "models": [
        "mimo",
        { "id": "gemma4", "contextWindow": 128000, "modalities": ["text", "image"] }
      ]
    },
    "openrouter": {
      "apiKey": "$OPENROUTER_KEY",
      "baseURL": "https://openrouter.ai/api/v1",
      "defaultModel": "deepseek/deepseek-v4-flash",
      "models": [
        { "id": "deepseek/deepseek-v4-flash", "contextWindow": 1000000, "reasoning": true },
        { "id": "deepseek/deepseek-v4-pro",   "contextWindow": 1048576, "reasoning": true }
      ]
    }
  }
}
```

Then just run:

```bash
agent-sh                          # uses defaultProvider (deepseek)
agent-sh --provider ollama        # use a specific provider
agent-sh --provider ollama --model gemma4  # override the default model
```

The `apiKey` field supports `$ENV_VAR` and `${ENV_VAR}` syntax — variables are expanded at runtime, so you don't store secrets in the file.

### Declaring model capabilities

Entries in a provider's `models` list can be plain strings (just the id) or objects that declare what the model can do. agent-sh uses these to size its context budget, cap output, route reasoning, and enable image input. Every field except `id` is optional.

```json
"models": [
  "deepseek-v4-flash",
  {
    "id": "gemma4",
    "contextWindow": 128000,
    "maxTokens": 8192,
    "modalities": ["text", "image"]
  },
  { "id": "mimo",            "reasoning": true },
  { "id": "deepseek-v4-pro", "contextWindow": 1000000, "reasoning": true, "echoReasoning": true }
]
```

| Field | Type | Default | Effect |
|---|---|---|---|
| `id` | `string` | — | Model identifier sent to the API (required). |
| `contextWindow` | `number` | provider-level `contextWindow`, else `60000` | Total token budget. Drives the `/context` display and the `autoCompactThreshold` auto-compaction trigger. |
| `maxTokens` | `number` | 40% of this model's `contextWindow` capped at `65536`, else `65536` | Max output (completion) tokens requested per turn. |
| `reasoning` | `boolean` | `false` | Marks the model as thinking-capable, so `/thinking` levels apply to it. |
| `modalities` | `("text" \| "image")[]` | `["text"]` | Input modalities. Include `"image"` to let the agent read image files (PNG/JPEG/GIF/WebP) with `read_file`; without it, attached images are dropped before the request. |
| `reasoningLevels` | `string[]` | provider-level `reasoningLevels`, else `off, low, medium, high, xhigh` | Thinking levels the model accepts, from `off, minimal, low, medium, high, xhigh, max`. `/thinking` offers only these, other choices map to the nearest, and declared levels are sent as is (no `xhigh` → `high` fallback). |
| `echoReasoning` | `boolean` | `false` | Echo `reasoning_content` back on assistant turns. Required by DeepSeek's reasoner; leave off otherwise (leaky proxies may forward it to the model as malformed input). |

A plain-string entry inherits the provider-level values and the defaults above. These provider-level fields apply to every model unless a per-model entry overrides them:

| Provider field | Effect |
|---|---|
| `contextWindow` | Fallback context window for models that don't declare their own. |
| `reasoningLevels` | Thinking levels for every model of this provider, e.g. `["off", "low", "medium", "high", "xhigh"]` for a gateway that accepts `xhigh`. |
| `reasoningShape` | Borrow another registered provider's reasoning-request shape by id (e.g. `"openrouter"`). Defaults to the OpenAI-compatible shape. |
| `echoReasoningPatterns` | Case-insensitive regex sources matched against model ids; a match defaults that model to `echoReasoning: true` (a per-model `echoReasoning` still wins). |

If neither level declares a `contextWindow`, agent-sh falls back to a conservative 60k-token budget. Override that fallback globally with the `AGENT_SH_DEFAULT_CONTEXT_WINDOW` environment variable (a positive integer; ignored otherwise).

### Switching models at runtime

- **`/model`** — show the current model
- **`/model <name>`** — switch to a specific model (may cross providers; API key and base URL are reconfigured automatically)

Switching mid-conversation preserves your conversation state — only the LLM endpoint changes.

### CLI Flags

| Flag | Environment Variable | Description |
|---|---|---|
| `--provider <name>` | — | Use a named provider from settings.json |
| `--model <name>` | — | Model name (overrides provider default) |
| `--api-key <key>` | `OPENAI_API_KEY` | API key for OpenAI-compatible API |
| `--base-url <url>` | `OPENAI_BASE_URL` | Base URL for API endpoint |
| `--shell <path>` | `SHELL` | Shell to use (default: `/bin/bash`) |
| `--backend <name>` | — | Agent backend to launch (e.g. `ash`, `pi`); per-session override of `settings.defaultBackend`, does not persist. Errors out if the named backend isn't registered. |
| `-e, --extensions` | — | Extensions to load (comma-separated, repeatable) |
| `-p, --print [prompt]` | — | Run one prompt headless and exit; see [Headless mode](#headless-mode) |
| `--output <format>` | — | With `-p`: `text` (default) or `json` |
| `--no-stdin` | — | With `-p`: don't read stdin |

**Precedence** (highest to lowest): CLI flags → environment variables → provider profile in settings.json → defaults.

### General Settings

| Setting | Default | Description |
|---|---|---|
| `defaultProvider` | — | Which provider to use when no `--provider` flag is given |
| `defaultBackend` | `"ash"` | Which agent backend to activate. Set to an extension backend name (e.g. `"claude-code"`, `"pi"`) to use it by default |
| `extensions` | `[]` | Extensions to load (npm packages or file paths) |
| `historySize` | `500` | Max agent query history entries (persisted across sessions) |
| `shellTruncateThreshold` | `20` | Shell output lines before spill-to-tempfile |
| `shellHeadLines` / `shellTailLines` | `10` / `10` | Lines kept from start/end when output is spilled |
| `autoCompactThreshold` | `0.5` | Fraction of the model's context window at which conversation auto-compacts |
| `historyMaxBytes` | `104857600` | Max size of `~/.agent-sh/history` before front-truncation (100MB) |
| `historyStartupEntries` | `100` | Prior history entries injected as `[Prior session history]` preamble on launch |
| `maxCommandOutputLines` | `3` | Max tool output lines shown inline in TUI |
| `readOutputMaxLines` | `10` | Max read tool output lines shown inline (0 = hidden) |
| `diffMaxLines` | `Infinity` | Max diff lines rendered in the TUI. Defaults to no limit |
| `skillPaths` | `[]` | Extra directories to scan for skills (supports `~` expansion) |
| `diagnose` | `false` | Enable the `diagnose` tool — lets the agent evaluate JS expressions against its own runtime state (introspection; agent already has bash, so this is convenience, not new capability) |
| `startupBanner` | `true` | Show the startup banner (backend / model / extensions / skills) on launch |
| `promptIndicator` | `true` | Show a subtle agent-sh indicator in the shell prompt |
| `toolMode` | `"api"` | How tools are presented to the LLM. `"api"` sends all tool schemas. `"deferred"` bundles extension tools behind a `use_extension(name, args)` meta-tool (saves prompt tokens, loses schema fidelity). `"deferred-lookup"` keeps extension schemas dormant until the model calls `load_tool(names[])` — loaded tools then become first-class on the next turn with full schemas. `"inline"` describes tools as text. |
| `disabledExtensions` | `[]` | Names of user extensions in `~/.agent-sh/extensions/` to skip when auto-discovering. Match by basename without extension for files (`"peer-mesh"` matches `peer-mesh.ts`) or by directory name for dir-style extensions (`"superash"` matches `superash/index.ts`). Avoids having to rename files to `.disabled`. |
| `disabledBuiltins` | `[]` | Names of built-in extensions to disable. |

## Startup Banner

On launch, agent-sh displays a structured startup banner showing:

- **Backend** — which agent backend is active (`ash`, `claude-code`, `pi`, etc.)
- **Model** — current model with provider in brackets (e.g. `deepseek-v4-flash [deepseek]`)
- **Extensions** — loaded extensions (from CLI `-e`, settings, or `~/.agent-sh/extensions/`)
- **Skills** — discovered skills (global + project)

Set `startupBanner: false` in settings to disable.

## Shell Context

The agent automatically receives structured context about your shell session with each query:

- **Current working directory** — tracked via OSC 7 escape sequences
- **Recent commands and output** — new shell activity since the last turn is wrapped as `<shell_events>` inside `<query_context>` and prepended to your query
- **Long outputs are spilled to tempfiles** — outputs over `shellTruncateThreshold` lines are written to `<tmpdir>/agent-sh-<pid>/<id>.out` at capture; the agent sees head+tail plus the path and recovers the full text via the built-in `read_file` tool

This means you can run a failing command, then type `> fix this` and the agent knows exactly what happened — including a pointer to the full output if it got truncated. See [Context Management](context-management.md) for the full design.

## Slash Commands

| Command | Description |
|---|---|
| `/help` | Show available commands |
| `/model [name]` | Show current model; with a name, switch to that model |
| `/backend [name]` | List backends, or switch to a named backend |
| `/thinking [level]` | Set reasoning effort (off, low, medium, high) |
| `/compact` | Compact conversation (free up context space) |
| `/context` | Show context budget usage (active tokens vs. budget) |
| `/history [on\|off\|status]` | Pause/resume cross-session history writes for this session (no cache invalidation) |
| `/reload` | Reload user extensions from `~/.agent-sh/extensions/` |

See [Context Management](context-management.md) for how `/compact` and `/context` work, and [Extensions: Custom Agent Backends](extensions.md#custom-agent-backends) for `/backend`.
