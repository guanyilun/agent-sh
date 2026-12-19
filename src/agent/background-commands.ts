import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionContext } from "../shell/host-types.js";
import type { AgentSurface } from "./host-types.js";
import { executeCommand, killSession, type ExecutorSession } from "../utils/executor.js";
import { describe, JobTable, type Job } from "../utils/jobs.js";

export const BASH_JOBS_TOOL = "bash_jobs";
const TAIL_BYTES = 8 * 1024;

export interface BackgroundCommands {
  start(command: string, timeoutMs: number): Job;
}

interface CommandRun { session: ExecutorSession; logPath: string }

function tail(text: string, bytes = TAIL_BYTES): string {
  return text.length <= bytes ? text : `[… earlier output in the log]\n${text.slice(-bytes)}`;
}

function lastLine(chunk: string): string {
  const lines = chunk.split("\n").map((l) => l.trim()).filter(Boolean);
  return (lines[lines.length - 1] ?? "").slice(0, 120);
}

/** Shell commands the agent runs in the background; finishing wakes an idle agent. */
export function activateBackgroundCommands(
  ctx: ExtensionContext,
  agent: AgentSurface,
  opts: { getCwd: () => string; getEnv: () => Record<string, string> },
): BackgroundCommands {
  const { bus } = ctx;
  const runs = new Map<number, CommandRun>();
  const logDir = path.join(os.tmpdir(), "agent-sh-jobs");
  let logSeq = 0;

  const jobs = new JobTable(() => {
    scheduleWake();
    bus.emit("agent:pending-work-changed", {});
  });

  const needsWake = () => jobs.unread().filter((j) => !j.announced);
  let agentBusy = false;
  bus.on("agent:processing-start", () => { agentBusy = true; });
  bus.on("agent:processing-done", () => { agentBusy = false; scheduleWake(); });
  // Batch jobs that finish close together into one note.
  const scheduleWake = () => { setTimeout(wake, 100); };
  function wake(): void {
    if (agentBusy) return;
    const fresh = needsWake();
    if (!fresh.length) return;
    for (const j of fresh) j.announced = true;
    const list = fresh.map((j) => `#${j.id} ${j.label} (${j.status})`).join(", ");
    bus.emit("agent:steer", { text: `[background] Finished: ${list}. Read the output with ${BASH_JOBS_TOOL}.` });
    bus.emit("agent:pending-work-changed", {});
  }
  bus.onPipe("agent:pending-work", (p) => ({ count: p.count + jobs.running().length + needsWake().length }));

  const killAll = () => {
    for (const run of runs.values()) if (!run.session.done) killSession(run.session);
  };
  bus.on("agent:reset-session", () => { jobs.clear(); runs.clear(); });
  ctx.onDispose(() => { jobs.clear(); runs.clear(); });
  process.once("exit", killAll);

  agent.registerContextProducer("background-commands", () => {
    const shown = jobs.list().filter((j) => j.status === "running" || !j.read);
    if (!shown.length) return null;
    return [
      "Background commands:",
      ...shown.map((j) => `- ${describe(j)}`),
      `Read output with ${BASH_JOBS_TOOL}; don't rerun a command that is still running.`,
    ].join("\n");
  });

  const start = (command: string, timeoutMs: number): Job => {
    fs.mkdirSync(logDir, { recursive: true });
    const logPath = path.join(logDir, `${process.pid}-${++logSeq}.log`);
    const log = fs.createWriteStream(logPath);
    let run: CommandRun | undefined;
    const label = `$ ${command.replace(/\s+/g, " ").slice(0, 80)}`;
    const job = jobs.start(label, (signal, progress) => {
      const { session, done } = executeCommand({
        command, cwd: opts.getCwd(), env: opts.getEnv(), timeout: timeoutMs,
        onOutput: (chunk) => {
          log.write(chunk);
          const line = lastLine(chunk);
          if (line) progress(line);
        },
      });
      run = { session, logPath };
      signal.addEventListener("abort", () => killSession(session), { once: true });
      return done.then(() => {
        log.end();
        const output = tail(session.output) || "(no output)";
        return {
          content: `exit code ${session.exitCode}; full log: ${logPath}\n\n${output}`,
          isError: session.exitCode !== 0,
        };
      });
    });
    if (run) runs.set(job.id, run);
    return job;
  };

  const ok = (content: string) => ({ content, exitCode: 0, isError: false });
  const error = (content: string) => ({ content, exitCode: 1, isError: true });

  agent.registerTool({
    name: BASH_JOBS_TOOL,
    description:
      "Manage commands started with bash run_in_background: `list` them, read a job's `output` " +
      "(the tail so far while it runs, the result once finished), `wait` for one (or all running) to finish, or `cancel` one.",
    input_schema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["list", "output", "wait", "cancel"] },
        id: { type: "number", description: "Job number; for wait, omit to wait for all running jobs" },
        timeoutSeconds: { type: "number", description: "wait only; default 600" },
      },
      required: ["action"],
    },
    getDisplayInfo: () => ({ kind: "execute", icon: "⤵" }),
    formatCall: (args) => [args.action, args.id !== undefined ? `#${args.id}` : ""].filter(Boolean).join(" "),

    async execute(args, _onChunk, execCtx) {
      const job = args.id === undefined ? undefined : jobs.get(Number(args.id));
      if (args.id !== undefined && !job) return error(`No background job #${args.id}.`);
      switch (args.action) {
        case "list":
          return ok(jobs.list().map(describe).join("\n") || "No background jobs.");
        case "output": {
          if (!job) return error("output needs an id.");
          if (job.status !== "running") return ok(jobs.read(job));
          const run = runs.get(job.id);
          return ok(`${describe(job)}; full log: ${run?.logPath ?? "(none)"}\n\n${tail(run?.session.output ?? "") || "(no output yet)"}`);
        }
        case "wait": {
          const targets = job ? [job] : jobs.running();
          await jobs.wait(targets, Math.max(1, Number(args.timeoutSeconds ?? 600)) * 1000, execCtx?.signal);
          const finished = job ? (job.status === "running" ? [] : [job]) : jobs.unread();
          const still = targets.filter((j) => j.status === "running");
          const parts = [
            ...finished.map((j) => jobs.read(j)),
            ...(still.length ? [`Still running: ${still.map(describe).join("; ")}`] : []),
          ];
          return ok(parts.join("\n\n") || "No background jobs to wait for.");
        }
        case "cancel":
          if (!job) return error("cancel needs an id.");
          if (job.status !== "running") return ok(`#${job.id} already ${job.status}.`);
          jobs.cancel(job);
          return ok(`Cancelled #${job.id}.`);
        default:
          return error(`Unknown action: ${args.action}`);
      }
    },
  });

  return { start };
}
