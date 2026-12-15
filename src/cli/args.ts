import { PACKAGE_VERSION } from "../utils/package-version.js";
import type { AppConfig } from "../shell/host-types.js";

const HELP_TEXT = `agent-sh — a shell-first terminal where AI is one keystroke away

Usage: agent-sh [options]
       agent-sh init [--force]            Scaffold ~/.agent-sh/ (settings, examples, AGENTS.md)
       agent-sh install <spec> [--force] [--sync-deps] [--dev]
                                          Install an extension (bundled name, file:, npm:, github:)
                                          --sync-deps rewrites a stale agent-sh pin to the host version
                                          --dev links the extension against the running host's core (local development)
       agent-sh uninstall <name>          Remove an installed extension
       agent-sh list                      List installed extensions
       agent-sh auth login [provider] [--profile name] [--browser|--device]
                                          Sign in or store an API key
       agent-sh auth logout <provider> [--profile name]
       agent-sh auth use <provider> <profile>  Select a profile for new sessions
       agent-sh auth list                 Show configured providers
       agent-sh run <file> [--dry-run] [--resume [id]] [args...]
                                          Run a workflow file headless, with the setup it declares in \`config\`
                                          (agent-sh run <file> --help lists the file's own arguments)
       agent-sh run --status [id]         Show a workflow run's subagents: queued, working, done (newest run if no id)

Provider Profiles:
  --profile <name>    Use a Codex profile for this session only
  --provider <name>   Use a provider from ~/.agent-sh/settings.json
  --model <name>      Override default model

Direct LLM API:
  --api-key <key>     API key for OpenAI-compatible provider (or set OPENAI_API_KEY)
  --base-url <url>    Base URL for API (or set OPENAI_BASE_URL)

General Options:
  --backend <name>    Agent backend to launch (e.g. ash, pi); overrides settings.defaultBackend for this session
  --shell <path>      Shell to use (default: $SHELL or /bin/bash)
  -p, --print [text]  Run one prompt without the shell/TUI, print the reply, and exit.
                      Piped stdin is appended to the prompt. Use --print=<text>
                      for a prompt that starts with "-".
  --no-stdin          With -p: don't read stdin, even when it's piped
  --output <format>   With -p: text (default) or json (one event object per line)
  -e, --extensions    Extensions to load (comma-separated, repeatable)
  -h, --help          Show this help
  -V, --version       Print version and exit

Environment Variables:
  OPENAI_API_KEY     API key for LLM provider
  OPENAI_BASE_URL    Base URL override (e.g., http://localhost:11434/v1 for Ollama)

Examples:
  # Use a configured provider
  agent-sh --provider openai

  # Direct API access
  agent-sh --api-key "$KEY" --model gpt-4o

  # Local model via Ollama
  agent-sh --base-url http://localhost:11434/v1 --model llama3

  # One-off, no TUI
  git diff | agent-sh -p "review this diff"

Inside the shell:
  Type normally        Commands run in your real shell
  > <query>           Ask the AI agent (it decides how to help)
  > /help             Show available slash commands
  Ctrl-C              Cancel agent response (or signal shell as usual)
`;

export interface CliConfig extends AppConfig {
  /** Set by -p/--print; "" when the prompt comes only from stdin. */
  print?: string;
  output?: "text" | "json";
  noStdin?: boolean;
}

export function parseArgs(argv: string[], env: NodeJS.ProcessEnv = process.env): CliConfig {
  let model: string | undefined;
  let extensions: string[] | undefined;
  let provider: string | undefined;
  let profile: string | undefined;
  let backend: string | undefined;
  let shell = env.SHELL || "/bin/bash";

  let apiKey: string | undefined;
  let baseURL: string | undefined;
  let print: string | undefined;
  let output: CliConfig["output"];
  let noStdin: boolean | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--model" && argv[i + 1]) {
      model = argv[++i]!;
    } else if (arg === "--api-key" && argv[i + 1]) {
      apiKey = argv[++i]!;
    } else if (arg === "--base-url" && argv[i + 1]) {
      baseURL = argv[++i]!;
    } else if (arg === "--profile" || arg.startsWith("--profile=")) {
      if (profile) throw new Error("Specify --profile only once");
      profile = arg === "--profile" ? argv[++i] : arg.slice("--profile=".length);
      if (!profile || profile.startsWith("-")) throw new Error("--profile requires a name");
    } else if (arg === "--provider" && argv[i + 1]) {
      provider = argv[++i]!;
    } else if (arg === "--backend" && argv[i + 1]) {
      backend = argv[++i]!;
    } else if (arg === "--shell" && argv[i + 1]) {
      shell = argv[++i]!;
    } else if ((arg === "--extensions" || arg === "-e") && argv[i + 1]) {
      const exts = argv[++i]!.split(",").map((s) => s.trim());
      extensions = extensions ? [...extensions, ...exts] : exts;
    } else if (arg === "-p" || arg === "--print") {
      const next = argv[i + 1];
      print = next !== undefined && !next.startsWith("-") ? argv[++i]! : "";
    } else if (arg.startsWith("--print=")) {
      print = arg.slice("--print=".length);
    } else if (arg === "--no-stdin") {
      noStdin = true;
    } else if (arg === "--output" && argv[i + 1]) {
      const fmt = argv[++i]!;
      if (fmt !== "text" && fmt !== "json") {
        console.error(`agent-sh: --output must be "text" or "json", got "${fmt}"`);
        process.exit(1);
      }
      output = fmt;
    } else if (arg === "--version" || arg === "-V") {
      console.log(PACKAGE_VERSION);
      process.exit(0);
    } else if (arg === "--help" || arg === "-h") {
      console.log(HELP_TEXT);
      process.exit(0);
    }
  }

  return { shell, model, extensions, apiKey, baseURL, provider, profile, backend, print, output, noStdin };
}
