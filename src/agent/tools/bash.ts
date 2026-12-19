import { executeCommand, killSession } from "../../utils/executor.js";
import type { EventBus } from "../../core/event-bus.js";
import type { ToolDefinition } from "../types.js";
import type { BackgroundCommands } from "../background-commands.js";

const BACKGROUND_TIMEOUT_S = 24 * 60 * 60;

export function createBashTool(opts: {
  getCwd: () => string;
  getEnv: () => Record<string, string>;
  bus: EventBus;
  /** Present only for the main agent: enables run_in_background. */
  background?: BackgroundCommands;
}): ToolDefinition {
  const backgroundProps = opts.background
    ? {
        run_in_background: {
          type: "boolean",
          description:
            "Return at once with a job number and keep the command running (builds, test suites, servers). " +
            "You are told when it finishes; read its output with bash_jobs. Default timeout: none (24 h).",
        },
      }
    : {};
  return {
    name: "bash",
    description:
      "Execute a bash command in an isolated subprocess. Output is captured and returned. " +
      "Does not affect the user's shell state. " +
      "cwd is set to the working directory from the shell context. " +
      "Keep commands focused; avoid long-running or blocking processes" +
      (opts.background ? " (set run_in_background for those). " : ". ") +
      "Always check the returned exit code before treating output as success. " +
      "Do NOT use bash for file searching — use grep/glob instead. " +
      "Do NOT use bash for reading files — use read_file instead.",
    input_schema: {
      type: "object",
      properties: {
        command: {
          type: "string",
          description: "The bash command to execute",
        },
        timeout: {
          type: "number",
          description: "Timeout in seconds (default: 60)",
        },
        description: {
          type: "string",
          description:
            "Short description of what this command does (e.g., 'Install dependencies', 'Run test suite')",
        },
        ...backgroundProps,
      },
      required: ["command"],
    },

    showOutput: true,
    modifiesFiles: true,

    getDisplayInfo: (args) => ({
      kind: "execute",
      icon: "▶",
      locations: [],
    }),

    async execute(args, onChunk, ctx) {
      const command = args.command as string;
      // AGENT_SH_BASH_MAX_TIMEOUT (seconds) caps what the agent may ask for (e.g. on a shared login node).
      const cap = Number(process.env.AGENT_SH_BASH_MAX_TIMEOUT) || Infinity;
      const timeout = Math.min((args.timeout as number) ?? 60, cap) * 1000;

      // Let extensions intercept before execution
      const intercepted = opts.bus.emitPipe("agent:terminal-intercept", {
        command,
        cwd: opts.getCwd(),
        intercepted: false,
        output: "",
      });
      if (intercepted.intercepted) {
        return {
          content: intercepted.output,
          exitCode: 0,
          isError: false,
        };
      }

      if (args.run_in_background === true && opts.background) {
        const seconds = Math.min((args.timeout as number) ?? BACKGROUND_TIMEOUT_S, cap);
        const job = opts.background.start(command, seconds * 1000);
        return {
          content: `Started background job #${job.id}. You'll be told when it finishes; read its output with bash_jobs.`,
          exitCode: 0,
          isError: false,
        };
      }

      const { session, done } = executeCommand({
        command,
        cwd: opts.getCwd(),
        env: opts.getEnv(),
        timeout,
        onOutput: onChunk,
      });

      const started = Date.now();
      const onAbort = () => killSession(session);
      ctx?.signal?.addEventListener("abort", onAbort, { once: true });
      try {
        await done;
      } finally {
        ctx?.signal?.removeEventListener("abort", onAbort);
      }

      let content = session.truncated
        ? `[output truncated, showing last portion]\n${session.output}`
        : session.output;
      if (session.exitCode === -1 && !ctx?.signal?.aborted && Date.now() - started >= timeout - 50) {
        content = `${content ? content + "\n" : ""}[killed after the ${timeout / 1000} s timeout` +
          (timeout / 1000 === cap ? " (the most this machine allows: AGENT_SH_BASH_MAX_TIMEOUT)]" : "]");
      }

      return {
        content: content || "(no output)",
        exitCode: session.exitCode,
        isError: session.exitCode !== 0,
      };
    },
  };
}
