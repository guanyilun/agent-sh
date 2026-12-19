/** One table of background jobs (commands, subagent runs, detached tool calls) shared by core and extensions. */
import type { AgentSurface } from "./host-types.js";
import type { EventBus } from "../core/event-bus.js";
import { describe, JobTable, type Job, type JobOutcome } from "../utils/jobs.js";

export const JOBS_TOOL = "jobs";
const SERVICE = "jobs:service";

export type JobWork = (signal: AbortSignal, progress: (line: string) => void) => Promise<JobOutcome>;

export interface BackgroundJobs {
  /** `peek` returns output so far, for `jobs output` on a running job. */
  start(label: string, work: JobWork, opts?: { peek?: () => string }): Job;
  list(): Job[];
  get(id: number): Job | undefined;
  /** Output so far of a running job that can report it. */
  peek(id: number): string;
  /** Stops a running job; false if there is no such running job. */
  cancel(id: number): boolean;
  /** Off: finishing shows a notice instead of waking the agent, and isn't pending work. */
  setWake(enabled: boolean): void;
}

interface HostContext {
  bus: EventBus;
  call(name: string, ...args: unknown[]): unknown;
  define(name: string, fn: (...args: never[]) => unknown): unknown;
  hasBase?(name: string): boolean;
  onDispose(fn: () => void): void;
  registerCommand?(name: string, description: string, handler: (args: string) => void | Promise<void>): void;
}

/** The host's job service, created on first use so core and extensions share one table. */
export function ensureBackgroundJobs(ctx: HostContext, agent: Pick<AgentSurface, "registerTool" | "registerContextProducer">): BackgroundJobs {
  const existing = ctx.hasBase?.(SERVICE) ? ctx.call(SERVICE) as BackgroundJobs | undefined : undefined;
  if (existing) return existing;
  const service = createBackgroundJobs(ctx, agent);
  ctx.define(SERVICE, () => service);
  return service;
}

function createBackgroundJobs(ctx: HostContext, agent: Pick<AgentSurface, "registerTool" | "registerContextProducer">): BackgroundJobs {
  const { bus } = ctx;
  const peeks = new Map<number, () => string>();
  let wakeEnabled = true;

  const changed = () => {
    bus.emit("agent:jobs-changed", { running: jobs.running().length, unread: jobs.unread().length });
    bus.emit("agent:pending-work-changed", {});
  };
  const jobs = new JobTable((job) => {
    if (!wakeEnabled) {
      bus.emit("ui:info", { message: `Background job #${job.id} (${job.label}) ${job.status}; the agent sees it on your next message.` });
    }
    scheduleWake();
    changed();
  });

  const needsWake = () => jobs.unread().filter((j) => !j.announced);
  let agentBusy = false;
  bus.on("agent:processing-start", () => { agentBusy = true; });
  bus.on("agent:processing-done", () => { agentBusy = false; scheduleWake(); });
  // Batch jobs that finish close together into one note.
  const scheduleWake = () => { setTimeout(wake, 100); };
  function wake(): void {
    if (agentBusy || !wakeEnabled) return;
    const fresh = needsWake();
    if (!fresh.length) return;
    for (const j of fresh) j.announced = true;
    const list = fresh.map((j) => `#${j.id} ${j.label} (${j.status})`).join(", ");
    bus.emit("agent:steer", { text: `[background] Finished: ${list}. Read the result${fresh.length > 1 ? "s" : ""} with ${JOBS_TOOL}.` });
    changed();
  }
  bus.onPipe("agent:pending-work", (p) => ({
    count: p.count + jobs.running().length + (wakeEnabled ? needsWake().length : 0),
  }));

  const clear = () => { jobs.clear(); peeks.clear(); changed(); };
  bus.on("agent:reset-session", clear);
  ctx.onDispose(clear);
  // Child processes would otherwise outlive the host.
  const onExit = () => { for (const j of jobs.running()) j.controller.abort(); };
  process.once("exit", onExit);
  ctx.onDispose(() => process.off("exit", onExit));

  agent.registerContextProducer("background-jobs", () => {
    const shown = jobs.list().filter((j) => j.status === "running" || !j.read);
    if (!shown.length) return null;
    return [
      "Background jobs:",
      ...shown.map((j) => `- ${describe(j)}`),
      `Read finished jobs with ${JOBS_TOOL}; don't redo work a running one covers.`,
    ].join("\n");
  });

  const ok = (content: string) => ({ content, exitCode: 0, isError: false });
  const error = (content: string) => ({ content, exitCode: 1, isError: true });
  const read = (job: Job) => { const text = jobs.read(job); changed(); return text; };

  agent.registerTool({
    name: JOBS_TOOL,
    description:
      "Manage background jobs (commands, subagent runs, calls the user moved to the background): `list` them, " +
      "get a job's `output` (the result once finished, output so far while it runs), `wait` for one (or all running) to finish, or `cancel` one.",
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
        case "output":
        case "result": {
          if (!job) return error("output needs an id.");
          if (job.status !== "running") return ok(read(job));
          const sofar = peeks.get(job.id)?.() ?? "";
          return ok(`${describe(job)}. Not finished; use wait to block until it is.${sofar ? `\n\nOutput so far:\n${sofar}` : ""}`);
        }
        case "wait": {
          const targets = job ? [job] : jobs.running();
          await jobs.wait(targets, Math.max(0.01, Number(args.timeoutSeconds ?? 600)) * 1000, execCtx?.signal);
          const finished = job ? (job.status === "running" ? [] : [job]) : jobs.unread();
          const still = targets.filter((j) => j.status === "running");
          const parts = [
            ...finished.map(read),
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

  ctx.registerCommand?.("jobs", "List background jobs, or /jobs cancel <id>", (input) => {
    const [sub, id] = input.trim().split(/\s+/);
    if (sub === "cancel") {
      const job = jobs.get(Number(id));
      if (!job || job.status !== "running") { bus.emit("ui:error", { message: `No running background job #${id ?? ""}` }); return; }
      jobs.cancel(job);
      bus.emit("ui:info", { message: `Cancelled #${job.id}.` });
      return;
    }
    bus.emit("ui:info", { message: jobs.list().map(describe).join("\n") || "No background jobs." });
  });

  return {
    start(label, work, opts) {
      const job = jobs.start(label, work);
      if (opts?.peek) peeks.set(job.id, opts.peek);
      changed();
      return job;
    },
    list: () => jobs.list(),
    get: (id) => jobs.get(id),
    peek: (id) => peeks.get(id)?.() ?? "",
    cancel(id) {
      const job = jobs.get(id);
      if (!job || job.status !== "running") return false;
      jobs.cancel(job);
      return true;
    },
    setWake(enabled) { wakeEnabled = enabled; changed(); },
  };
}
