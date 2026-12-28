# ashi

[![npm version](https://img.shields.io/npm/v/@guanyilun/ashi.svg)](https://www.npmjs.com/package/@guanyilun/ashi)
[![license](https://img.shields.io/npm/l/@guanyilun/ashi.svg)](https://github.com/guanyilun/agent-sh/blob/main/LICENSE)

`ash` (the built-in agent of [agent-sh](https://github.com/guanyilun/agent-sh)) running as a standalone interactive TUI — no shell underneath, just the agent.

Same backend, tools, slash commands, providers, and skills as `agent-sh`, mounted in a chat-style interface with session history, branching, and compaction with conversation recall.

Rendering is **decoupled** — even *how* ashi draws tool calls and results is a swappable render extension. Same agent, same conversation; load a different render extension and the whole TUI restyles, no code changes:

| pi-style rendering | claude-code-style rendering |
|---|---|
| ![ashi rendering tool calls pi-style](https://raw.githubusercontent.com/guanyilun/agent-sh/main/assets/ashi-pi-style.png) | ![ashi rendering tool calls claude-code-style](https://raw.githubusercontent.com/guanyilun/agent-sh/main/assets/ashi-claude-code-style.png) |

The claude-code-style renderer is [ashi-ink](https://github.com/guanyilun/agent-sh/tree/main/examples/extensions/ashi-ink), a working Ink (React) renderer; see [Extending ashi](#extending-ashi) for the contract.

## Install

```bash
npm install -g @guanyilun/ashi
ashi
```

Reads `~/.agent-sh/settings.json` for provider profiles and defaults, same file as `agent-sh`. The quickest path is exporting `OPENROUTER_API_KEY` or `OPENAI_API_KEY` and running `ashi`.

To scaffold the config directory from scratch:

```bash
ashi init          # creates ~/.agent-sh/settings.json and AGENTS.md
ashi auth login    # store an API key interactively
```

## Usage

```bash
ashi                                   # launch with defaults
ashi --provider openrouter             # pick a provider profile
ashi --model anthropic/claude-sonnet-4 # override model
ashi -e claude-code-bridge --backend claude-code  # swap the agent backend
```

### CLI flags

```
--provider <name>    Provider profile from ~/.agent-sh/settings.json
--model <id>         Override model
--api-key <key>      Direct API key
--base-url <url>     OpenAI-compatible base URL
--backend <name>     Agent backend (default: ash). Requires the matching
                     backend extension to be loaded, e.g. via -e.
-e, --extensions     Extra extensions to load (comma-separated)
```

The built-in backend is `ash`. To use a different one (claude-code, opencode, pi), load the corresponding bridge extension with `-e` and pass `--backend <name>`.

### Management subcommands

```
ashi install <name> [--force]   Install an extension into ~/.agent-sh/extensions/
ashi uninstall <name>           Remove an installed extension
ashi list                       List installed extensions
ashi auth login [provider]      Store an API key (interactive)
ashi auth logout <provider>     Remove a stored key
ashi auth list                  Show configured providers
ashi init [--force]             Scaffold ~/.agent-sh/ (settings, AGENTS.md)
```

These mirror `agent-sh`'s management commands so `ashi` works as a standalone CLI without needing the full `agent-sh` install.

### Keybindings

```
Esc          Cancel active turn
Ctrl+C       Clear editor
Ctrl+D       Quit (when editor is empty)
Ctrl+T       Toggle thinking-block visibility (hidden by default)
Shift+Tab    Cycle thinking level (off → low → medium → high → …)
Ctrl+O       Expand/collapse the tool calls and results of the latest turn
Ctrl+B       Move running tool calls to the background
```

The current thinking level is shown in the footer as `[level]` next to the model name.

`Ctrl+B` hands running tool calls to background jobs: the agent's turn goes on (or ends) while they keep running, and the agent is told when they finish. The footer shows `⧗ N jobs` while jobs run and `N finished` until the agent reads their results; `/jobs` opens a picker of jobs, newest first and kept up to date: Enter shows a job's output (so far, while it runs), `x` cancels it. `/jobs cancel <id>` still works without the picker. Inside tmux, Ctrl+B is the prefix key, so press it twice.

Subagents show live: while `spawn_agent` or `run_workflow` runs, its block lists one row per agent (status, model, current tool call, tokens, time). Background runs show the same rows above the input. `/tasks` picks one of this session's subagents. Enter shows its conversation: the task, its prose, each tool call and the start of each result. On a running agent, `s` sends it a message, which it sees after its current step, and `x` cancels that agent alone: the rest of its fan-out or workflow goes on, and the cancelled agent reports "cancelled by the user".

Typing `/` (commands) or `@` (files) opens a suggestion popup: ↑/↓ to move, Tab or Enter to accept, Esc to dismiss.

## Sessions

Many sessions per cwd, fresh by default:

```
/resume       Browse past sessions in this cwd (interactive picker)
/new          Start a fresh session (discards in-memory context)
/name <text>  Set a display name for the current session
/sessions     Text dump of all sessions in this cwd
```

Each session is its own tree (one JSONL file per session). Every entry has an `id` and `parentId`; sibling branches stay on disk; you can rewind and branch within a session.

```
/fork              Interactive in-session tree picker
/fork <id-prefix>  Direct rewind to a specific entry
/branch            Text dump of the active branch (root → leaf)
```

Storage: `~/.agent-sh/extensions/ashi/history/<cwd-slug>/sessions/<id>.jsonl`. Each line is a `SessionEntry`:

```typescript
type SessionEntry =
  | { type: "session"; id; parentId: null; cwd; timestamp; version }
  | { type: "message"; id; parentId; timestamp; message: AgentMessage }
  | { type: "compaction"; id; parentId; timestamp; summary; firstKeptId; tokensBefore };
```

Raw `AgentMessage` objects are stored verbatim (full tool call arguments, tool results, etc.) so `/resume` and `/fork` faithfully reconstruct the original conversation.

## Compaction

When the prompt reaches the configured threshold or you run `/compact`, ashi keeps recent messages and replaces the older messages in the prompt with a summary. The original messages stay in the session file.

By default, ashi builds a bounded summary from message excerpts with stable IDs. The optional [ashi-compact-llm extension](../ashi-compact-llm.ts) can supply a structured summary instead.

The agent can use `conversation_recall` to recover saved text and tool calls on the active branch, even after you resume a session.

- `browse` lists messages newest first.
- `search` finds case-insensitive literal text in the original messages, including text omitted from the summary.
- `expand` takes a `turn_id` from a summary, browse or search and returns the message text in pages of up to 12,000 characters.

Follow the returned `offset` to continue. Recall excludes sibling branches, other sessions, shell exchanges, reasoning metadata and binary attachments.

## Display configuration

The bundled TUI detects a light or dark terminal background at startup. To choose a mode,
merge the following setting into `~/.agent-sh/settings.json` and restart `ashi`.

```json
{ "ashi": { "theme": "terminal" } }
```

| Mode | Behavior |
| --- | --- |
| `auto` (default) | Query the terminal background once with OSC 11 and select the light or dark palette. If no usable reply arrives within 120 ms (1 s over SSH), use `COLORFGBG` when available, then fall back to dark. |
| `terminal` | Use the terminal's ANSI colors for accents, code and diffs. Leave message and tool backgrounds transparent. |
| `light` | Use dark text and accents with pale message and diff backgrounds. |
| `dark` | Use the original dark palette. |

Explicit modes skip the query. None of the modes changes the terminal's own settings.
Restart `ashi` to repeat automatic detection after changing the terminal profile.

Per-tool compactness lives under `ashi.display` in `~/.agent-sh/settings.json`:

```json
{
  "ashi": {
    "display": {
      "default": { "result": "preview", "previewLines": 5, "expandedLines": 200 },
      "read":    { "result": "hidden" },
      "ls":      { "result": "hidden" },
      "grep":    { "result": "summary" },
      "bash":    { "result": "preview" },
      "edit":    { "result": "preview" },
      "write":   { "result": "preview" }
    }
  }
}
```

`result` modes:

- `"hidden"` — call line only while streaming; line count (`↳ 42 lines`) after completion.
- `"summary"` — 2-line tail while streaming; line count after completion.
- `"preview"` — last `previewLines` lines of output (default 5), with a `... (N more lines)` hint when content overflows.

For `edit_file` / `write_file`, the diff frame is treated as the output and follows the same gating: shown for `preview`, hidden for `hidden`/`summary` (the call line already carries `+12 -3` stats). The line-count hint is suppressed for diff-producing tools so edits stay quiet.

Hit `Ctrl+O` to toggle expansion across all tool entries in chat — result bodies show their output regardless of mode, and call lines with truncated labels (e.g. long `bash` commands) reveal their full text. Press again to collapse. Expanded output is still tail-capped to `expandedLines` (default 200) so `Ctrl+O` on a huge result can't flood the scrollback — the rest shows as a `… (N earlier lines hidden)` note. The agent always receives the full output; only the on-screen display is bounded.

Each tool inherits from `default` and is overridden by its own block. Unknown tool names fall through to `default`.

By default the agent's tool calls between two pieces of prose fold into a header with counts (`▶ tools  9 calls  ✓ 8  ✗ 1`) and a row for the latest call (`└ $ make test  ✓ 12 lines`). `Ctrl+O` opens the folded runs of the latest turn into the per-tool view described above. Set `"toolDisplay": "detailed"` under `ashi` to always show every call that way.

## Extending ashi

Other extensions can customize chat and tool-result rendering — and even swap the whole
TUI renderer (pi-tui, [Ink](https://github.com/guanyilun/agent-sh/tree/main/examples/extensions/ashi-ink), …) — without forking ashi. See **[EXTENDING.md](EXTENDING.md)**
for the chat/tool render hooks, the declarative tool render schema, and the renderer
contract. For non-render concerns (commands, settings, tools, providers), use the
standard [agent-sh extension API](https://github.com/guanyilun/agent-sh/blob/main/docs/extensions.md).

## Install from source

Alternative to the npm install, useful for hacking on ashi itself:

```bash
agent-sh install ashi          # copies examples/extensions/ashi → ~/.agent-sh/extensions/ashi
export PATH="$HOME/.agent-sh/bin:$PATH"
```

`agent-sh install` runs `npm install` and `npm run build` in the copied directory and symlinks the built bin into `~/.agent-sh/bin/`.

By default the copy pulls the **published** `agent-sh` from npm. When ashi's source depends on an unreleased core — a kernel change you haven't published yet — add `--dev` so the install links against the checkout you're running instead:

```bash
agent-sh install ashi --dev --force
```

`--dev` repoints the copied package's `agent-sh` dependency at the running host's checkout (the one the global `agent-sh` is linked to). The build then sees the local types, and a later `npm run build` at the repo root flows through without reinstalling — the kernel rebuild rule from [Development](#development) applies. Re-run the install to refresh ashi's own dist after frontend changes.

## Development

`@guanyilun/ashi` depends on the published `agent-sh` package. To iterate against a local checkout, use `npm link`:

```bash
# one-time: register the local agent-sh checkout
cd /path/to/agent-sh
npm run build
npm link

# in ashi, point its agent-sh dependency at the linked checkout
cd examples/extensions/ashi
npm install
npm link agent-sh

npm run dev      # tsx-driven, no compile step
# or: npm run build && node dist/cli.js
```

Rebuild agent-sh (`npm run build` at the repo root) whenever you change the kernel — the link picks up `dist/` directly. To go back to the published version, run `npm unlink agent-sh && npm install` inside `examples/extensions/ashi`.

## License

MIT
