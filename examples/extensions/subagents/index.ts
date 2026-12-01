/** Named, parallel and background subagents (spawn_agent), scripted workflows (run_workflow); see README.md. */
import type { AgentContext, ExtensionContext } from "agent-sh/types";
import type { ToolDefinition } from "agent-sh/agent/types";
import { runSubagent, type SubagentOptions, type SubagentRunMeta } from "agent-sh/agent/subagent";
import { effectiveReasoningLevel, getSettings, reloadSettings } from "agent-sh/settings";
import { delegatedTools } from "agent-sh/runtime";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { discoverAgents, findAgent, fromRegistration, type AgentDef, type AgentRegistration } from "./agents.js";
import { describe, JobTable, type JobOutcome } from "./jobs.js";
import { Semaphore } from "./semaphore.js";
import { GlobalSlots, type Release } from "./global-slots.js";
import { controlProblem } from "./control.js";
import { applyRole, applyRoleFresh, rolesProblems, splitProviderModel, type RoleDef, type RoleEntry } from "./models.js";
import { RunStore } from "./runs.js";
import { coerce, example, normalizeSchema, validate } from "./schema.js";
import * as os from "node:os";
import {
  ArgsError, describeFile, discoverWorkflows, formatResult, helpText, runWorkflow, TrustStore, workflowArgs,
  type WorkflowRegistration,
  type TaskControl, type TaskResult, type WorkflowDef,
} from "./workflows.js";
import type { RunSpec } from "./workflow-types.js";
import { isPython, pythonModule } from "./python.js";
import { writeRootsVerdict } from "./write-roots.js";
import { clipMiddle, FinishedSubagents } from "./finished.js";
import { clipDetail, shortenPaths } from "./describe.js";

export type { Workflow, WorkflowApi, RunSpec, JsonSchema } from "./workflow-types.js";
export type { AgentRegistration } from "./agents.js";
export type { WorkflowRegistration } from "./workflows.js";

const TOOL_NAME = "spawn_agent";
// A model call that has sent nothing by then is retried as a network failure; an unreachable backend used to hold a
// first call for 35-46 min.  Generous: slow first tokens of 1-2 min are normal on a busy endpoint.
const FIRST_BYTE_MS = 240_000;
const LIVE_CHARS = 6000;                   // the most of a live file shown per model call
const WORKFLOW_TOOL = "run_workflow";
const JOBS_TOOL = "subagent_jobs";
const SUBMIT_TOOL = "submit_result";
const CHILD_EXCLUDED = new Set([TOOL_NAME, WORKFLOW_TOOL, JOBS_TOOL]);
const BACKGROUND_PARAM = {
  type: "boolean",
  description: `Return at once and run in the background. Its status shows in your context each turn; read the result with ${JOBS_TOOL}.`,
};
const PARENT_CONTEXT_CHARS = 12_000;
/** Above this, fan-out answers are clipped to a share each; `resume` re-reads one in full. */
const FANOUT_RESULT_CHARS = 24_000;

interface TaskSpec { agent?: string; task: string; resume?: string; tools?: string[]; system?: string; model?: string; provider?: string; thinking?: string; role?: string; write?: string[]; maxSteps?: number; live?: string; env?: string; contextTokens?: number }

const RUN_CONFIG_KEYS = ["agents", "concurrency", "maxIterations", "maxRuns", "budgetTokens", "budgetUncached", "python", "retry", "steerDir", "control", "roles"];
const RETRY_KEYS = ["windowMin", "firstCall"];

interface RunFileConfig {
  base: string;
  agents?: string | string[];
  /** Agents working at once: a number, or a dict of limits by "provider:model", provider or model, with "default"
   *  for everything else (each key its own pool), e.g. { default: 4, codex: 20, "flatiron:XiaomiMiMo/MiMo-V2.6-Pro-MOPD": 1 }. */
  concurrency?: number | Record<string, number>;
  maxIterations?: number;
  maxRuns?: number;
  budgetTokens?: number;
  /** Cap on uncached tokens (new prompt + completion): what a provider bills, unlike a total that counts every
   *  resent conversation again. */
  budgetUncached?: number;
  python?: string;
  /** Transient model-call failures: keep retrying the same model for windowMin minutes (default 45) from the first
   *  failure; firstCall: also before the agent's first response (default false: the fixed few attempts there). */
  retry?: { windowMin?: number; firstCall?: boolean };
  /** A folder (relative to the run file) where `<label>.steer.md` steers the running agent of that label once. */
  steerDir?: string;
  /** A Unix socket path (relative to the run file) for the run's control socket: status and steer by label. */
  control?: string;
  /** Role name -> model, provider, thinking, over the agent-sh settings' subagents.roles for this run. */
  roles?: Record<string, RoleEntry>;
}

interface RunFileRequest {
  file: string;
  module: Record<string, unknown>;
  args: string;
  tokens?: string[];
  dryRun?: boolean;
  resume?: string;
  signal: AbortSignal;
  progress: (line: string) => void;
}

interface RunExtras {
  extraTools?: ToolDefinition[];
  systemNote?: string;
  shouldStop?: () => boolean;
  onUsage?: (totalTokens: number, cachedTokens?: number, detail?: Record<string, unknown>) => void;
  onMessage?: (message: Record<string, unknown>) => void;
  onStart?: () => void;
  history?: unknown[];
  onHistory?: (messages: unknown[]) => void;
  onMeta?: (meta: SubagentRunMeta) => void;
  steer?: () => string[];
  onDegraded?: (reason: "iterations" | "budget") => void;
}

export default function activate(ctx: ExtensionContext & AgentContext): void {
  const { bus } = ctx;
  // A run file's config overrides settings; it has no main agent to wake.
  const runConfig = ctx.list?.().includes("run:config") ? ctx.call("run:config") as RunFileConfig : undefined;
  const settings = {
    ...ctx.getExtensionSettings("subagents", {
      maxConcurrency: 4, maxIterations: 25, maxRunsPerWorkflow: 50, backgroundWake: true, workflowTokenBudget: 0,
      roles: {} as Record<string, RoleEntry>,
      // limits shared by every run of this user ({"my-provider": 4}: provider, provider:model or model), held as lock
      // files in globalConcurrencyDir: an endpoint's capacity, where config.concurrency is one run's choice
      globalConcurrency: {} as Record<string, number>, globalConcurrencyDir: "",
    }),
    ...definedOnly({
      maxConcurrency: typeof runConfig?.concurrency === "object" ? runConfig.concurrency.default : runConfig?.concurrency,
      maxIterations: runConfig?.maxIterations,
      maxRunsPerWorkflow: runConfig?.maxRuns,
      workflowTokenBudget: runConfig?.budgetTokens,
      backgroundWake: runConfig ? false : undefined,
    }),
  };
  if (runConfig) bus.onPipe("run:checks", (p) => ({ ...p, handled: [...p.handled, ...RUN_CONFIG_KEYS], problems: [...p.problems, ...retryProblems(runConfig.retry), ...concurrencyProblems(runConfig.concurrency), ...controlProblems(runConfig), ...rolesProblems(runConfig.roles, "config.roles")] }));
  const roles: Record<string, RoleEntry> = { ...(settings.roles ?? {}) };
  // the same source the run's roles came from, read again (the settings file is cached until reloaded)
  const settingsRoles = (): Record<string, RoleEntry> | undefined => {
    reloadSettings();
    return ctx.getExtensionSettings("subagents", { roles: {} as Record<string, RoleEntry> }).roles;
  };
  for (const [name, def] of Object.entries(runConfig?.roles ?? {}))
    roles[name] = typeof def === "string" || typeof roles[name] !== "object" ? def : { ...(roles[name] as RoleDef), ...def };
  const retryWindowMs = (runConfig?.retry?.windowMin ?? 45) * 60_000;
  const retryFirstCall = runConfig?.retry?.firstCall ?? false;
  // A path (e.g. a venv's interpreter) is relative to the run file; a bare name is looked up on PATH.
  const python = runConfig?.python?.includes("/") ? path.resolve(runConfig.base, runConfig.python) : runConfig?.python;
  const runAgentDirs = [runConfig?.agents ?? []].flat().map(d => path.resolve(runConfig!.base, d));
  const extDir = path.dirname(fileURLToPath(import.meta.url));
  const bundledDir = path.join(extDir, "agents");
  const userDir = ctx.getStoragePath("agents");
  const userWorkflowDir = ctx.getStoragePath("workflows");
  const trust = new TrustStore(path.join(ctx.getStoragePath("subagents"), "trusted-workflows.json"));
  const runs = new RunStore(ctx.getStoragePath("workflow-runs"));
  const dryRuns = new RunStore(path.join(os.tmpdir(), `agent-sh-dry-runs-${process.pid}`));
  // Shared by foreground and background runs so background work can't flood the provider.
  const slots = new Semaphore(Math.max(1, settings.maxConcurrency));
  const finished = new FinishedSubagents<TaskSpec>();
  // Per-provider or per-model pools (capacity-limited models next to uncapped ones), created on first use.
  const limits = typeof runConfig?.concurrency === "object" ? runConfig.concurrency : {};
  const pools = new Map<string, Semaphore>();
  const slotFor = (spec: TaskSpec, def: AgentDef | undefined): Semaphore => {
    const model = spec.model ?? def?.model;
    const key = [spec.provider && model && `${spec.provider}:${model}`, spec.provider, model]
      .find((k): k is string => !!k && k !== "default" && typeof limits[k] === "number");
    if (!key) return slots;
    if (!pools.has(key)) pools.set(key, new Semaphore(Math.max(1, limits[key]!)));
    return pools.get(key)!;
  };
  // Default: the agent-sh home, which every run's sandbox keeps writable, so runs started there share the slots.
  const agentHome = process.env.AGENT_SH_HOME ? path.resolve(process.env.AGENT_SH_HOME) : path.join(os.homedir(), ".agent-sh");
  const globalSlots = new GlobalSlots(settings.globalConcurrencyDir || path.join(agentHome, "global-slots"),
                                      settings.globalConcurrency ?? {});
  if (runConfig) bus.onPipe("run:checks", (p) => {
    const problem = globalSlots.writableProblem();
    return problem ? { ...p, problems: [...p.problems, problem] } : p;
  });

  // Status goes in dynamic context, results come back as tool results, and a
  // short note wakes the agent only when it's idle with unread results.
  const jobs = new JobTable((job) => {
    if (!settings.backgroundWake) {
      bus.emit("ui:info", { message: `Background run #${job.id} (${job.label}) ${job.status}; the agent sees it on your next message.` });
    }
    scheduleWake();
    bus.emit("agent:pending-work-changed", {});
  });
  const needsWake = () => jobs.unread().filter(j => !j.announced);
  let agentBusy = false;
  bus.on("agent:processing-start", () => { agentBusy = true; });
  bus.on("agent:processing-done", () => { agentBusy = false; scheduleWake(); });
  // Batch runs that finish close together into one note.
  const scheduleWake = () => { setTimeout(wake, 100); };
  function wake(): void {
    if (agentBusy || !settings.backgroundWake) return;
    const fresh = needsWake();
    if (!fresh.length) return;
    for (const j of fresh) j.announced = true;
    const list = fresh.map(j => `#${j.id} ${j.label} (${j.status})`).join(", ");
    bus.emit("agent:steer", { text: `[background] Finished: ${list}. Read the result${fresh.length > 1 ? "s" : ""} with ${JOBS_TOOL}.` });
    bus.emit("agent:pending-work-changed", {});
  }
  bus.onPipe("agent:pending-work", (p) => ({
    count: p.count + jobs.running().length + (settings.backgroundWake ? needsWake().length : 0),
  }));
  bus.on("agent:reset-session", () => jobs.clear());
  ctx.onDispose(() => jobs.clear());

  ctx.agent.registerContextProducer("background-subagents", () => {
    const shown = jobs.list().filter(j => j.status === "running" || !j.read);
    if (!shown.length) return null;
    return [
      "Background subagent runs:",
      ...shown.map(j => `- ${describe(j)}`),
      `Read finished runs with ${JOBS_TOOL}; don't redo work a running one covers.`,
    ].join("\n");
  });

  // Other extensions add agents and workflows by advising these handlers (see README).
  ctx.define("subagents:agents", () => [] as (AgentRegistration | string)[]);
  ctx.define("subagents:workflows", () => [] as WorkflowRegistration[]);
  const registered = <T>(name: string): T[] => [ctx.call(name) ?? []].flat() as T[];

  // Precedence, lowest first: bundled, registered by extensions, yours, the project's, the run file's.
  const loadAgents = () => {
    const agents = discoverAgents([bundledDir]);
    for (const r of registered<AgentRegistration | string>("subagents:agents")) {
      const def = fromRegistration(r);
      if (def) agents.set(def.name, def);
    }
    const local = discoverAgents([userDir, path.join(ctx.call("cwd") as string, ".agent-sh", "agents"), ...runAgentDirs]);
    for (const [name, def] of local) agents.set(name, def);
    return agents;
  };

  const loadWorkflows = () => {
    const projectDir = path.join(ctx.call("cwd") as string, ".agent-sh", "workflows");
    const found = discoverWorkflows([{ dir: path.join(extDir, "workflows"), scope: "bundled" }]);
    for (const w of registered<WorkflowRegistration>("subagents:workflows")) {
      if (w?.name && w.file) found.set(w.name, { name: w.name, file: w.file, scope: "extension", description: w.description ?? describeFile(w.file) });
    }
    const local = discoverWorkflows([
      { dir: userWorkflowDir, scope: "user" },
      // From $HOME the project dir is the user dir; don't demote the user's own workflows to untrusted.
      ...(samePath(projectDir, userWorkflowDir) ? [] : [{ dir: projectDir, scope: "project" as const }]),
    ]);
    for (const [name, def] of local) found.set(name, def);
    return found;
  };
  const untrustedHint = (wf: WorkflowDef) =>
    `Workflow "${wf.name}" is a project file (${wf.file}) that hasn't been trusted in its current form. ` +
    `Ask the user to review it and run /workflow trust ${wf.name}.`;

  ctx.agent.registerInstruction("subagent-guide", [
    `You have a ${TOOL_NAME} tool for delegating work to subagents with their own fresh context.`,
    "Use it for work that needs many tool calls you don't need to see: exploration, review, independent implementation.",
    "Prefer a named agent when one fits. Pass several `tasks` to run independent work in parallel.",
    "Subagents don't see this conversation unless the agent inherits context, so write a self-contained task.",
    `Set \`background: true\` on ${TOOL_NAME} or ${WORKFLOW_TOOL} to keep working while it runs; its status shows in your context and you read the result with ${JOBS_TOOL}.`,
    "Don't run a writing agent in the background on files you are editing yourself.",
  ].join("\n"));

  ctx.agent.registerTool({
    name: TOOL_NAME,
    description:
      "Delegate a focused task to a subagent with its own fresh context. Returns the subagent's final answer. " +
      "Give `agent` + `task` for one subagent, or `tasks` to run several in parallel. " +
      "Each answer is tagged with a subagent id (e.g. s3): pass it as `resume` with a `task` to continue that " +
      "subagent's conversation (follow-up questions, fixing what it reported, or finishing after a step limit), " +
      "or `resume` alone to read its full answer when a parallel result was clipped.",
    input_schema: {
      type: "object",
      properties: {
        agent: { type: "string", description: "Named agent to use (see list below). Omit for an ad-hoc subagent." },
        task: { type: "string", description: "What the subagent should do" },
        resume: { type: "string", description: "Id of a finished subagent (e.g. s3) to continue with `task`; without `task`, returns its full last answer" },
        tools: {
          type: "array",
          items: { type: "string" },
          description: "Ad-hoc subagents only: tool names to allow (default: all)",
        },
        tasks: {
          type: "array",
          description: "Run these in parallel instead of a single task",
          items: {
            type: "object",
            properties: {
              agent: { type: "string" },
              task: { type: "string" },
              resume: { type: "string" },
              tools: { type: "array", items: { type: "string" } },
            },
          },
        },
        background: BACKGROUND_PARAM,
      },
    },

    getDisplayInfo: () => ({ kind: "execute", icon: "⤵" }),

    formatCall: (args) => {
      const tasks = args.tasks as TaskSpec[] | undefined;
      if (tasks?.length) return `${tasks.length} parallel: ${tasks.map(specName).join(", ")}`;
      const task = String(args.task ?? "");
      const label = args.resume ? `resume ${args.resume}${task ? `: ${task}` : ""}` : args.agent ? `${args.agent}: ${task}` : task;
      return label.length > 80 ? label.slice(0, 79) + "…" : label;
    },

    async execute(args, onChunk, execCtx) {
      const specs: TaskSpec[] = (args.tasks as TaskSpec[] | undefined)?.length
        ? (args.tasks as TaskSpec[])
        : args.task || args.resume ? [{
          agent: args.agent as string | undefined, task: args.task ? String(args.task) : "",
          tools: args.tools as string[] | undefined, resume: args.resume as string | undefined,
        }]
        : [];
      if (specs.length === 0) return error("Provide `task` or `tasks`.");
      const empty = specs.findIndex(s => !s.task && !s.resume);
      if (empty >= 0) return error(`tasks[${empty}] needs a \`task\` (or a \`resume\` id).`);

      const agents = loadAgents();
      const unknown = specs.filter(s => !s.resume && s.agent && !findAgent(agents, s.agent)).map(s => s.agent);
      if (unknown.length) {
        return error(`Unknown agent: ${unknown.join(", ")}. Available: ${[...agents.keys()].join(", ") || "(none)"}`);
      }
      const gone = specs.filter(s => s.resume && !finished.get(s.resume)).map(s => s.resume);
      if (gone.length) {
        return error(`Unknown subagent id: ${gone.join(", ")}. Resumable: ${finished.ids().join(", ") || "(none)"}`);
      }
      // Identical entries would only repeat the same work in another slot.
      const seen = new Map<string, number>();
      for (const [i, s] of specs.entries()) {
        const key = JSON.stringify([s.resume ?? s.agent ?? null, s.task, s.tools ?? null]);
        const first = seen.get(key);
        if (first !== undefined) return error(`tasks[${i}] repeats tasks[${first}]; give each parallel task its own scope.`);
        seen.set(key, i);
      }

      const work = (signal?: AbortSignal, progress?: (line: string) => void) => runSpecs(specs, agents, signal, progress);
      if (args.background) {
        const label = specs.length > 1 ? `${specs.length} parallel: ${specs.map(specName).join(", ")}` : specName(specs[0]!);
        return startBackground(label, work);
      }
      return toolResult(await work(execCtx?.signal, onChunk ? (line) => onChunk(`${line}\n`) : undefined));
    },
  });

  // Re-read per request so project agents follow the cwd.
  ctx.agent.adviseToolSchema(TOOL_NAME, (next) => {
    const view = next();
    const list = [...loadAgents().values()].map(a => `- ${a.name}: ${a.description}`).join("\n");
    return list ? { ...view, description: `${view.description}\n\nNamed agents:\n${list}` } : view;
  });

  ctx.agent.registerTool({
    name: WORKFLOW_TOOL,
    description:
      "Run a saved workflow: a script that coordinates subagents (sequences, parallel steps, loops) and returns its result. " +
      "Pass `args` as the workflow expects them (free text). Every run is logged with an id; `resume` an interrupted " +
      "or failed run by id to reuse the subagent results it already has.",
    input_schema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Workflow name (see list below); optional with `resume`" },
        args: { type: "string", description: "Arguments for the workflow; with `resume`, defaults to the earlier run's" },
        resume: { type: "string", description: "Id of an earlier run of this workflow to resume" },
        budgetTokens: { type: "number", description: "Cap on subagent tokens for this run (default: subagents.workflowTokenBudget)" },
        background: BACKGROUND_PARAM,
      },
    },
    getDisplayInfo: () => ({ kind: "execute", icon: "⤵" }),
    formatCall: (args) => args.resume ? `resume ${args.resume}` : [args.name, args.args].filter(Boolean).join(" "),

    async execute(args, onChunk, execCtx) {
      const resumeId = args.resume === undefined ? undefined : String(args.resume);
      const previous = resumeId ? runs.get(resumeId) : undefined;
      if (resumeId && !previous) return error(`No workflow run ${resumeId}. Recent runs: /workflow runs`);
      const name = String(args.name ?? previous?.workflow ?? "");
      if (previous && previous.workflow !== name) return error(`Run ${resumeId} is of workflow "${previous.workflow}", not "${name}".`);

      const workflows = loadWorkflows();
      const wf = workflows.get(name);
      if (!wf) return error(`Unknown workflow: ${name || "(none given)"}. Available: ${[...workflows.keys()].join(", ") || "(none)"}`);
      if (!trust.isTrusted(wf)) return error(untrustedHint(wf));

      const wfArgs = args.args !== undefined ? String(args.args) : previous?.args ?? "";
      const budgetTokens = Number(args.budgetTokens ?? settings.workflowTokenBudget) || undefined;
      const work = (signal: AbortSignal, progress: (line: string) => void) =>
        executeWorkflow(wf, wfArgs, { resumeId, budgetTokens, signal, progress,
          resumeHint: (id) => `${WORKFLOW_TOOL} { resume: "${id}" }` });
      if (args.background) return startBackground(`workflow ${wf.name}`, work);
      return toolResult(await work(execCtx?.signal ?? new AbortController().signal, (line) => onChunk?.(`${line}\n`)));
    },
  });

  ctx.agent.adviseToolSchema(WORKFLOW_TOOL, (next) => {
    const view = next();
    const list = [...loadWorkflows().values()]
      .map(w => `- ${w.name}: ${w.description || "(no description)"}${trust.isTrusted(w) ? "" : " [untrusted: the user must run /workflow trust " + w.name + "]"}`)
      .join("\n");
    return { ...view, description: `${view.description}\n\nWorkflows:\n${list || "(none yet)"}` };
  });

  ctx.agent.registerSkill(
    "writing-workflows",
    "How to write an agent-sh workflow script (run/all/schema/loops) and where to save it",
    path.join(extDir, "WORKFLOWS.md"),
  );
  ctx.agent.registerSkill(
    "writing-python-workflows",
    "How to write an agent-sh workflow as a Python asyncio program (run, Agent, race, checkpoint, typed answers, resume rules)",
    path.join(extDir, "PYTHON.md"),
  );
  ctx.agent.registerSkill(
    "using-subagents",
    "Choosing between spawn_agent, parallel tasks, background runs and workflows; running, monitoring, resuming and debugging workflow runs",
    path.join(extDir, "USING.md"),
  );

  ctx.registerCommand("workflow", "Workflows: /workflow [<name> [args] | trust <name> | runs | status [run id] | resume <run id>]", (input) => {
    const [first = "", ...rest] = input.trim().split(/\s+/).filter(Boolean);
    const workflows = loadWorkflows();

    if (!first) {
      const message = workflows.size
        ? [...workflows.values()].map(w =>
            `${w.name} — ${w.description || "(no description)"}${trust.isTrusted(w) ? "" : "  [untrusted]"}\n    ${w.file}`).join("\n")
        : `No workflows found. Add one to ${userWorkflowDir} or <project>/.agent-sh/workflows/`;
      bus.emit("ui:info", { message });
      return;
    }

    if (first === "runs") {
      const recent = runs.list();
      const message = recent.length
        ? recent.map(r => `${r.id}  ${r.workflow}  ${r.interrupted ? "interrupted" : r.status}  ${r.tokens} tokens` +
            `${r.resumedFrom ? `  (resumed from ${r.resumedFrom})` : ""}${r.error ? `\n    ${r.error}` : ""}`).join("\n")
        : "No workflow runs yet.";
      bus.emit("ui:info", { message });
      return;
    }

    if (first === "status") {
      bus.emit("ui:info", { message: runs.status(rest[0]) });
      return;
    }

    if (first === "resume") {
      const record = runs.get(rest[0] ?? "");
      if (!record) { bus.emit("ui:error", { message: `No workflow run ${rest[0] ?? "(none given)"}. See /workflow runs.` }); return; }
      bus.emit("agent:submit", {
        query: `Resume workflow run ${record.id} (${record.workflow}) with ${WORKFLOW_TOOL} { resume: "${record.id}" }, then report its result.`,
      });
      return;
    }

    if (first === "trust") {
      const wf = workflows.get(rest[0] ?? "");
      if (!wf) { bus.emit("ui:error", { message: `Unknown workflow: ${rest[0] ?? "(none given)"}` }); return; }
      trust.trust(wf);
      bus.emit("ui:info", { message: `Trusted ${wf.file} as it is now. Editing it will require trusting it again.` });
      return;
    }

    const wf = workflows.get(first);
    if (!wf) { bus.emit("ui:error", { message: `Unknown workflow: ${first}. Run /workflow to list them.` }); return; }
    if (!trust.isTrusted(wf)) {
      bus.emit("ui:error", { message: `${wf.file} is an untrusted project workflow. Review it, then run /workflow trust ${wf.name}.` });
      return;
    }
    const wfArgs = input.trim().slice(first.length).trim();
    bus.emit("agent:submit", {
      query: `Run the "${wf.name}" workflow with ${WORKFLOW_TOOL}${wfArgs ? ` and args ${JSON.stringify(wfArgs)}` : ""}, then report its result.`,
    });
  });

  ctx.agent.registerTool({
    name: JOBS_TOOL,
    description:
      "Manage background subagent runs: `list` them, get a finished run's `result`, `wait` for one (or all running) to finish, or `cancel` one.",
    input_schema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["list", "result", "wait", "cancel"] },
        id: { type: "number", description: "Run number; for wait, omit to wait for all running runs" },
        timeoutSeconds: { type: "number", description: "wait only; default 600" },
      },
      required: ["action"],
    },
    getDisplayInfo: () => ({ kind: "execute", icon: "⤵" }),
    formatCall: (args) => [args.action, args.id !== undefined ? `#${args.id}` : ""].filter(Boolean).join(" "),

    async execute(args, _onChunk, execCtx) {
      const job = args.id === undefined ? undefined : jobs.get(Number(args.id));
      if (args.id !== undefined && !job) return error(`No background run #${args.id}.`);
      const ok = (content: string) => ({ content, exitCode: 0, isError: false });

      switch (args.action) {
        case "list":
          return ok(jobs.list().map(describe).join("\n") || "No background runs.");
        case "result":
          if (!job) return error("result needs an id.");
          if (job.status === "running") return ok(`${describe(job)}. Not finished; use wait to block until it is.`);
          return ok(jobs.read(job));
        case "wait": {
          const targets = job ? [job] : jobs.running();
          await jobs.wait(targets, Math.max(1, Number(args.timeoutSeconds ?? 600)) * 1000, execCtx?.signal);
          const finished = job ? (job.status === "running" ? [] : [job]) : jobs.unread();
          const still = targets.filter(j => j.status === "running");
          const parts = [
            ...finished.map(j => jobs.read(j)),
            ...(still.length ? [`Still running: ${still.map(describe).join("; ")}`] : []),
          ];
          return ok(parts.join("\n\n") || "No background runs to wait for.");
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

  ctx.registerCommand("jobs", "List background subagent runs, or /jobs cancel <id>", (input) => {
    const [sub, id] = input.trim().split(/\s+/);
    if (sub === "cancel") {
      const job = jobs.get(Number(id));
      if (!job || job.status !== "running") { bus.emit("ui:error", { message: `No running background run #${id ?? ""}` }); return; }
      jobs.cancel(job);
      bus.emit("ui:info", { message: `Cancelled #${job.id}.` });
      return;
    }
    bus.emit("ui:info", { message: jobs.list().map(describe).join("\n") || "No background runs." });
  });

  ctx.registerCommand("agents", "List named subagents", () => {
    const agents = [...loadAgents().values()];
    const message = agents.length
      ? agents.map(a => `${a.name} — ${a.description}\n    ${a.source}`).join("\n")
      : `No agents found. Add markdown agent files to ${userDir}`;
    bus.emit("ui:info", { message });
  });

  ctx.define("workflow:help", async (req: { file: string; module: Record<string, unknown> }) => {
    const mod = isPython(req.file) ? await pythonModule(req.file, python) : req.module;
    (mod.dispose as (() => void) | undefined)?.();
    return helpText(path.basename(req.file), mod.args as Record<string, unknown> | undefined, mod.description as string | undefined);
  });

  ctx.define("workflow:run-file", async (req: RunFileRequest): Promise<JobOutcome & { refused?: boolean }> => {
    // `--resume` without an id continues this file's latest run.
    const resumeId = req.resume === "" ? runs.list(Infinity).find(r => r.file === req.file)?.id : req.resume;
    const earlier = resumeId ? runs.get(resumeId) : undefined;
    if (req.resume !== undefined && !earlier) {
      return { content: resumeId ? `No workflow run ${resumeId}.` : `No earlier run of ${req.file} to resume.`, isError: true, refused: true };
    }
    if (earlier && req.resume === "") req.progress(`resuming ${earlier.id}`);
    const name = path.basename(req.file).replace(/\.[^.]+$/, "");
    const wf: WorkflowDef = { name, description: "", file: req.file, scope: "user" };
    // A resume given no arguments repeats the earlier run's.
    const args = !req.tokens?.length && earlier?.argv ? earlier.argv : req.tokens ?? req.args;
    let mod = req.module;
    try {
      if (isPython(req.file)) mod = await pythonModule(req.file, python);
      workflowArgs(wf, mod, args);
    } catch (err) {
      (mod.dispose as (() => void) | undefined)?.();
      if (err instanceof ArgsError || isPython(req.file)) return { content: err instanceof Error ? err.message : String(err), isError: true, refused: true };
      throw err;
    }
    return executeWorkflow(wf, args, {
      resumeId, budgetTokens: settings.workflowTokenBudget || undefined, budgetUncached: runConfig?.budgetUncached,
      signal: req.signal, progress: req.progress,
      module: mod, dryRun: req.dryRun, resumeHint: (id) => `agent-sh run ${req.file} --resume ${id}`,
      quietMs: 60_000,
    });
  });

  ctx.define("workflow:status", (id?: string) => runs.status(id || undefined));

  async function executeWorkflow(wf: WorkflowDef, wfArgs: string | string[], opts: {
    resumeId?: string;
    budgetTokens?: number;
    budgetUncached?: number;
    signal: AbortSignal;
    progress: (line: string) => void;
    module?: Record<string, unknown>;
    dryRun?: boolean;
    resumeHint: (runId: string) => string;
    quietMs?: number;
  }): Promise<JobOutcome> {
    const run = (opts.dryRun ? dryRuns : runs).create(wf.name, wf.file, wfArgs, opts.resumeId);
    const footer = `(workflow run ${run.id}; log: ${run.dir})`;
    try {
      const result = await runWorkflow(wf, wfArgs, {
        runTask: opts.dryRun ? dryRunTask : runTask,
        complete: (messages) => ctx.call("llm:invoke", messages, { maxTokens: 4096 }) as Promise<string>,
        maxRuns: settings.maxRunsPerWorkflow,
      }, opts.signal, opts.progress, {
        run, replay: opts.resumeId ? runs.journal(opts.resumeId) : undefined, budgetTokens: opts.budgetTokens, budgetUncached: opts.budgetUncached, module: opts.module, quietMs: opts.quietMs, python,
        steerDir: runConfig?.steerDir ? path.resolve(runConfig.base, runConfig.steerDir) : undefined,
        controlPath: runConfig?.control && !opts.dryRun ? path.resolve(runConfig.base, runConfig.control) : undefined,
      });
      return { content: `${formatResult(result)}\n\n${footer}`, isError: false };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      opts.progress(`failed: ${message}`);
      return { content: `Workflow "${wf.name}" failed: ${message}\n\n${footer}. Fix the cause, then resume it with ${opts.resumeHint(run.id)}.`, isError: true };
    }
  }

  function startBackground(label: string, work: (signal: AbortSignal, progress: (line: string) => void) => Promise<JobOutcome>) {
    const job = jobs.start(label, work);
    bus.emit("agent:pending-work-changed", {});
    return {
      content: `Started background run #${job.id} (${label}). Its status shows in your context; read the result with ${JOBS_TOOL} when it finishes.`,
      exitCode: 0,
      isError: false,
    };
  }

  async function runSpecs(
    specs: TaskSpec[],
    agents: Map<string, AgentDef>,
    signal?: AbortSignal,
    progress?: (line: string) => void,
  ): Promise<JobOutcome> {
    type Outcome = { ok: boolean; text: string; name: string; id?: string; stopped?: string };
    const results = await Promise.all(specs.map(async (given, i): Promise<Outcome> => {
      // A resumed subagent keeps its agent, tools and conversation; only the task is new.
      const prior = given.resume ? finished.get(given.resume) : undefined;
      const spec = prior ? { ...prior.spec, task: given.task } : given;
      const name = spec.agent ?? "ad-hoc";
      if (prior && !given.task) return { ok: true, text: prior.text, name, id: prior.id };
      const id = prior?.id ?? finished.nextId();
      const label = specs.length > 1 ? `[${i + 1} ${name}]` : `[${name}]`;
      const line = progress ? (l: string) => progress(`${label} ${l}`) : undefined;
      let meta: SubagentRunMeta = {};
      try {
        const text = await runOne(spec, spec.agent ? findAgent(agents, spec.agent) : undefined, signal, line,
          { history: prior?.history, onMeta: (m) => { meta = m; } });
        if (meta.messages) finished.add({ id, spec, history: meta.messages, text });
        const stopped = meta.degraded === "iterations" ? "stopped: step limit" : meta.degraded === "budget" ? "stopped: token budget" : undefined;
        return { ok: true, text, name, id: meta.messages ? id : undefined, stopped };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        line?.(`failed: ${message}`);
        return { ok: false, text: `Subagent error: ${message}`, name };
      }
    }));

    if (specs.length === 1) {
      const r = results[0]!;
      const text = r.text || "(no response)";
      return { content: r.id ? `${text}\n\n[subagent ${r.id}]` : text, isError: !r.ok };
    }
    // Many long answers would flood the context: clip each to a share and point at `resume`.
    const total = results.reduce((n, r) => n + r.text.length, 0);
    const share = total > FANOUT_RESULT_CHARS ? Math.max(2_000, Math.floor(FANOUT_RESULT_CHARS / results.length)) : Infinity;
    const content = results.map((r, i) => {
      const tag = [r.name, r.id].filter(Boolean).join(" · ");
      const state = r.ok ? (r.stopped ? ` (${r.stopped})` : "") : " (failed)";
      const text = r.text || "(no response)";
      const body = r.id ? clipMiddle(text, share, `spawn_agent { resume: "${r.id}" } shows the full answer`) : text;
      return `## [${i + 1}] ${tag}${state}\n\n${body}`;
    }).join("\n\n");
    const done = results.filter(r => r.ok && !r.stopped).length;
    const partial = results.filter(r => r.stopped).length;
    const failed = results.filter(r => !r.ok).length;
    const header = `${results.length} subagents: ${done} done${partial ? `, ${partial} stopped early` : ""}${failed ? `, ${failed} failed` : ""}.`;
    return { content: `${header}\n\n${content}`, isError: results.every(r => !r.ok) };
  }

  async function dryRunTask(spec: RunSpec, ctl: TaskControl): Promise<TaskResult> {
    if (spec.agent && !findAgent(loadAgents(), spec.agent)) throw new Error(`unknown agent: ${spec.agent}`);
    applyRoleFresh(spec, roles, settingsRoles);
    const firstLine = spec.task.split("\n")[0]!.slice(0, 120);
    const value = spec.schema ? example(normalizeSchema(spec.schema)) : undefined;
    ctl.progress(`(dry run) ${firstLine}${value === undefined ? "" : ` → ${JSON.stringify(value)}`}`);
    return value === undefined
      ? { text: `[dry run: ${spec.agent ?? "ad-hoc"} would answer "${firstLine}"]` }
      : { text: JSON.stringify(value), value };
  }

  async function runTask(spec: RunSpec, ctl: TaskControl): Promise<TaskResult> {
    const def = spec.agent ? findAgent(loadAgents(), spec.agent) : undefined;
    if (spec.agent && !def) throw new Error(`unknown agent: ${spec.agent}`);
    if (!spec.schema) return { text: await runOne(spec, def, ctl.signal, ctl.progress, ctl) };

    // The schema becomes submit_result's parameters, so the agent fixes its own output.
    const schema = normalizeSchema(spec.schema);
    const wrapped = schema.type !== "object";
    const params = wrapped ? { type: "object", properties: { result: schema }, required: ["result"] } : schema;
    let submitted: { value: unknown } | undefined;
    const submit: ToolDefinition = {
      name: SUBMIT_TOOL,
      description: "Submit your final result; its arguments are the result. Call it once, when you are done.",
      input_schema: params,
      async execute(given) {
        // Habitual slips that lose nothing are repaired (a list sent as one string, one item where a list is asked);
        // the rest goes back with the shape spelled out, which a bare path ("$.facts must be array") did not convey.
        const { value: args, notes } = coerce(given, params);
        const problem = validate(args, params);
        if (problem) {
          return { content: `Invalid: ${problem}. The result must have this shape (placeholders for values): ${JSON.stringify(example(params))}. Fix it and call ${SUBMIT_TOOL} again.`, exitCode: 1, isError: true };
        }
        submitted = { value: wrapped ? (args as { result: unknown }).result : args };
        ctl.progress(SUBMIT_TOOL);
        return { content: notes.length ? `Recorded (adjusted: ${notes.slice(0, 5).join("; ")}).` : "Recorded.", exitCode: 0, isError: false };
      },
    };
    let degraded: "iterations" | "budget" | undefined;
    const text = await runOne(spec, def, ctl.signal, ctl.progress, {
      ...ctl,
      extraTools: [submit],
      systemNote: `When you are done, call ${SUBMIT_TOOL} with your result.`,
      shouldStop: () => submitted !== undefined,
      onDegraded: (reason) => { degraded = reason; },
    });
    return { text, value: submitted?.value, degraded };
  }

  function readLive(file: string): string {
    try {
      const text = fs.readFileSync(file, "utf8").trim();
      return text.length > LIVE_CHARS ? text.slice(0, LIVE_CHARS) + "\n[…]" : text;
    } catch {
      return "";
    }
  }

  async function runOne(
    given: TaskSpec,
    def: AgentDef | undefined,
    signal?: AbortSignal,
    progress?: (line: string) => void,
    extra: RunExtras = {},
  ): Promise<string> {
    const spec = splitProviderModel(applyRoleFresh(given, roles, settingsRoles), isProvider);
    const llmClient = clientFor(spec, def);

    const cwd = ctx.call("cwd") as string;
    const wanted = def ? def.tools : spec.tools;
    const allowlist = ctx.agent.getTools()
      .filter(t => !CHILD_EXCLUDED.has(t.name) && (!wanted || wanted.includes(t.name)))
      .map(t => t.name);
    // Pre-runtime test/embedding stubs have no instance identity or policy
    // dispatcher. Only those legacy contexts may use named handlers; an actual
    // runtime context must fail closed when its policy boundary is unavailable.
    const parent = !("instanceId" in ctx) && !ctx.list().includes("tool:execute") ? {
      ...ctx,
      list: () => [...ctx.list(), "tool:execute"],
      hasBase: (name: string) => name === "tool:execute" || ctx.list().includes(name),
      call: (name: string, ...args: unknown[]) => {
        if (name !== "tool:execute" || ctx.list().includes("tool:execute")) return ctx.call(name, ...args);
        const input = args[0] as { name: string; args: Record<string, unknown>; onChunk?: (chunk: string) => void; signal: AbortSignal };
        return ctx.call(`tool:${input.name}`, input.args, input.onChunk, { signal: input.signal });
      },
    } : ctx;
    const writeCheck = Array.isArray(spec.write) ? writeRootsVerdict(spec.write, cwd) : undefined;
    const tools = delegatedTools(parent, allowlist)
      .map(tool => ({
        ...tool,
        execute: async (args, onChunk, execCtx) => {
          const detail = describeCall(tool, args, cwd);
          progress?.(detail ? `${tool.name}: ${detail}` : tool.name);
          const refusal = writeCheck?.(tool.name, args as Record<string, unknown>);
          if (refusal) return refusal;
          // env: the agent's environment, run before each of its shell commands (on its own line, so a prelude that
          // ends in a comment or lacks a semicolon cannot swallow the command).  The agent's own text is what the
          // transcript and the write check see.
          // agentWrite: this agent's write roots, for the sandbox's per-command box (sandbox/agents.ts); ignored elsewhere
          const box = tool.name === "bash" && Array.isArray(spec.write) ? { agentWrite: spec.write } : {};
          if (spec.env && (tool.name === "bash" || tool.name === "pwsh") && typeof (args as { command?: unknown }).command === "string") {
            return tool.execute({ ...(args as Record<string, unknown>), ...box, command: `${spec.env}\n${(args as { command: string }).command}` }, onChunk, execCtx);
          }
          return tool.execute({ ...(args as Record<string, unknown>), ...box }, onChunk, execCtx);
        },
      } satisfies ToolDefinition))
      .concat(extra.extraTools ?? []);

    const parentContext = def?.inheritContext ? parentTranscript() : "";
    const systemPrompt = [
      def?.systemPrompt || spec.system || "You are a focused subagent. Complete the task and return a clear, concise result.",
      `Working directory: ${cwd}`,
      extra.systemNote,
      parentContext && `[Parent conversation, most recent last]\n${parentContext}`,
    ].filter(Boolean).join("\n\n");

    const meta: SubagentRunMeta = {};
    const slot = slotFor(spec, def);
    await slot.acquire();
    let heldGlobal: Release | undefined;
    let text: string;
    try {
      // the run's own slot first, then a global one, so a run's queued calls do not hold global slots
      const globalKey = globalSlots.keyFor(spec.provider, spec.model ?? def?.model);
      if (globalKey) heldGlobal = await globalSlots.acquire(globalKey, signal);
      if (signal?.aborted) throw new Error("cancelled");
      extra.onStart?.();
      text = await runSubagent({
        llmClient,
        cwd,
        tools,
        systemPrompt,
        task: spec.task,
        model: spec.model ?? def?.model,
        signal,
        maxIterations: spec.maxSteps ?? def?.maxIterations ?? settings.maxIterations,
        // live: a file the workflow rewrites; read before every model call, shown as dynamic context (outside the
        // cached prefix).  Empty or missing adds nothing.
        dynamicContext: spec.live ? () => readLive(path.resolve(cwd, spec.live!)) : undefined,
        reasoningParams: reasoningParams(spec.thinking ?? def?.thinking ?? defaultThinking(), spec.model ?? def?.model ?? llmClient.model, spec.provider),
        contextWindow: contextWindow(spec.model ?? def?.model ?? llmClient.model, spec.provider),
        outMeta: meta,
        // Each response is logged with the model and provider that produced it (a turn may override either).
        onUsage: extra.onUsage ? (u) => extra.onUsage!(u.total_tokens || u.prompt_tokens + u.completion_tokens, u.cached_tokens,
          { ...u, model: spec.model ?? def?.model ?? llmClient.model, provider: spec.provider ?? "default" }) : undefined,
        onMessage: extra.onMessage as SubagentOptions["onMessage"],
        shouldStop: extra.shouldStop,
        history: extra.history as SubagentOptions["history"],
        requestHeaders: requestHeadersFor(spec, def, systemPrompt, extra.history),
        // a workflow's agents run unattended for hours: ride out an endpoint outage inside the run (its steps are in
        // memory) rather than fail it and lose them (a 104-min critic turn lost to a cut stream, 2026-11-03)
        retryWindowMs,
        retryFirstCall,
        firstByteTimeoutMs: FIRST_BYTE_MS,
        contextTokens: spec.contextTokens,
        steer: extra.steer,
      });
      if (meta.messages) extra.onHistory?.(meta.messages);
      extra.onMeta?.(meta);
      if (meta.degraded === "iterations" || meta.degraded === "budget") extra.onDegraded?.(meta.degraded);
    } finally {
      heldGlobal?.();
      slot.release();
    }
    progress?.(signal?.aborted ? "cancelled"
      : meta.degraded === "iterations" ? "stopped: step limit reached"
      : meta.degraded === "budget" ? "stopped: token budget reached"
      : "done");
    return text;
  }

  // provider: this agent's own client on another configured provider (its endpoint and key resolved by the agent
  // backend; the key never leaves it), so one workflow can mix providers.  Kept per provider and model.
  const providerClients = new Map<string, SubagentOptions["llmClient"]>();
  const providerHeaders = new Map<string, ((info: { sessionId?: string }) => Record<string, string>) | undefined>();
  /** A provider the agent backend can resolve (registered and signed in); a yes is remembered, a no asked again. */
  const known = new Set<string>();
  function isProvider(name: string): boolean {
    if (known.has(name)) return true;
    try { if (ctx.call("agent:resolve-endpoint", { provider: name, id: "" })) known.add(name); } catch { /* not a provider */ }
    return known.has(name);
  }

  function clientFor(spec: TaskSpec, def: AgentDef | undefined): SubagentOptions["llmClient"] {
    const base = ctx.call("llm:get-client") as SubagentOptions["llmClient"] | undefined;
    if (!base) throw new Error("no LLM client available");
    if (!spec.provider) return base;
    const model = spec.model ?? def?.model;
    if (!model) throw new Error(`provider "${spec.provider}" needs a model`);
    const key = `${spec.provider}\u0000${model}`;
    let client = providerClients.get(key);
    if (!client) {
      const ep = ctx.call("agent:resolve-endpoint", { provider: spec.provider, id: model }) as
        { apiKey: string; baseURL?: string } | undefined;
      if (!ep) throw new Error(`provider "${spec.provider}" is not available (not registered, or no key or sign-in)`);
      client = base.fork({ apiKey: ep.apiKey, baseURL: ep.baseURL, provider: spec.provider, model });
      providerClients.set(key, client);
      providerHeaders.set(key, (ep as { buildRequestHeaders?: (info: { sessionId?: string }) => Record<string, string> }).buildRequestHeaders);
    }
    return client;
  }

  // A cache-routing key for providers that take one (the codex provider: prompt_cache_key).  Without it a child run
  // sent none and the ChatGPT backend served almost nothing from cache, even within one conversation (2026-11-03).
  // Keyed on the conversation's start (system prompt and first task), so every turn of one conversation, and
  // conversations that open alike, share it.
  function requestHeadersFor(spec: TaskSpec, def: AgentDef | undefined, systemPrompt: string,
                             history: unknown): Record<string, string> | undefined {
    if (!spec.provider) return undefined;
    const build = providerHeaders.get(`${spec.provider}\u0000${spec.model ?? def?.model}`);
    if (!build) return undefined;
    const first = Array.isArray(history) ? history.find((m: { role?: string }) => m?.role === "user") : undefined;
    const opening = first ? (typeof first.content === "string" ? first.content : JSON.stringify(first.content)) : spec.task;
    const id = crypto.createHash("sha256").update(systemPrompt).update("\u0000").update(String(opening).slice(0, 4000))
      .digest("hex").slice(0, 32);
    const h = build({ sessionId: `subagent-${id}` });
    return h && Object.keys(h).length ? h : undefined;
  }

  // The user's thinking level, for runs and agents that don't set one: the session's, or the saved setting
  // when there is no session (agent-sh run).
  function defaultThinking(): string | undefined {
    return bus.emitPipe("config:get-thinking", { level: "", levels: [], supported: true }).level || (ctx.call("config:settings")?.get() ?? getSettings()).thinkingLevel || undefined;
  }

  type CatalogModel = { id: string; provider: string; contextWindow?: number; reasoning?: boolean; supportsReasoningEffort?: boolean; reasoningLevels?: string[] };
  // The same id can be listed by several providers (gpt-5.5 on codex and on a gateway): match the run's provider,
  // else the session's active one, and never borrow another provider's entry when the run names its own.
  function findModel(modelId: string, provider?: string): CatalogModel | undefined {
    const models = (ctx.call("agent:get-models") ?? []) as CatalogModel[];
    if (provider) return models.find(m => m.id === modelId && m.provider === provider);
    const active = bus.emitPipe("config:get-models", { models: [], active: null }).active?.provider;
    return models.find(m => m.id === modelId && m.provider === active) ?? models.find(m => m.id === modelId);
  }

  // The model's window as its provider reports it, so long runs compact before they overflow.
  function contextWindow(modelId: string, provider?: string): number | undefined {
    return findModel(modelId, provider)?.contextWindow;
  }

  // As the main agent does: the model's nearest declared level, encoded by its provider's reasoning hook.
  function reasoningParams(level: string | undefined, modelId: string, provider?: string): Record<string, unknown> | undefined {
    if (!level) return undefined;
    const model = findModel(modelId, provider);
    if (model?.reasoning === false || model?.supportsReasoningEffort === false) return undefined;
    const effective = effectiveReasoningLevel(level, model?.reasoningLevels);
    let build: ((level: string) => Record<string, unknown>) | undefined;
    try {
      build = model && (ctx.call("agent:resolve-endpoint", { provider: model.provider, id: model.id }) as { buildReasoningParams?: typeof build } | undefined)?.buildReasoningParams;
    } catch { /* no endpoint resolver (e.g. a bare runtime) */ }
    if (build) {
      const params = build(effective);
      return Object.keys(params).length ? params : undefined;
    }
    if (effective === "off") return undefined;
    return { reasoning_effort: effective === "xhigh" && !model?.reasoningLevels ? "high" : effective };
  }

  function parentTranscript(): string {
    const { messages } = bus.emitPipe("context:snapshot", {
      messages: [], contextWindow: 0, activeTokens: 0, skipTokens: true,
    });
    const lines: string[] = [];
    for (const m of messages as { role?: string; content?: unknown }[]) {
      if (m.role !== "user" && m.role !== "assistant") continue;
      const text = messageText(m.content).trim();
      if (text) lines.push(`${m.role}: ${text}`);
    }
    const joined = lines.join("\n\n");
    return joined.length > PARENT_CONTEXT_CHARS ? "…" + joined.slice(-PARENT_CONTEXT_CHARS) : joined;
  }
}

function samePath(a: string, b: string): boolean {
  const real = (p: string) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
  return real(a) === real(b);
}

function describeCall(tool: ToolDefinition, args: Record<string, unknown>, cwd: string): string {
  let detail = "";
  try { detail = tool.formatCall?.(args) ?? ""; } catch {}
  if (!detail) {
    const v = args.command ?? args.path ?? args.pattern ?? args.query;
    if (typeof v === "string") detail = v;
  }
  detail = detail.split(cwd + path.sep).join("").split(cwd).join(".").replace(/\s+/g, " ").trim();
  return clipDetail(shortenPaths(detail));
}

function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map(p => (p && typeof p === "object" && (p as any).type === "text" ? String((p as any).text ?? "") : "")).join("");
}

function error(content: string) {
  return { content, exitCode: 1, isError: true };
}

function definedOnly<T extends Record<string, unknown>>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;
}

function specName(s: TaskSpec): string {
  return s.resume ? `resume ${s.resume}` : s.agent ?? "ad-hoc";
}

function toolResult(o: JobOutcome) {
  return { content: o.content, exitCode: o.isError ? 1 : 0, isError: o.isError };
}

function retryProblems(retry: unknown): string[] {
  if (retry === undefined) return [];
  if (!retry || typeof retry !== "object" || Array.isArray(retry)) return ["config.retry must be a dict(windowMin=..., firstCall=...)"];
  const r = retry as Record<string, unknown>;
  return [
    ...Object.keys(r).filter(k => !RETRY_KEYS.includes(k)).map(k => `config.retry.${k} isn't a retry option (${RETRY_KEYS.join(", ")}).`),
    ...(r.windowMin !== undefined && !(typeof r.windowMin === "number" && r.windowMin >= 0) ? ["config.retry.windowMin must be a number of minutes >= 0"] : []),
    ...(r.firstCall !== undefined && typeof r.firstCall !== "boolean" ? ["config.retry.firstCall must be true or false"] : []),
  ];
}

function concurrencyProblems(concurrency: unknown): string[] {
  if (concurrency === undefined || typeof concurrency === "number") return [];
  if (!concurrency || typeof concurrency !== "object" || Array.isArray(concurrency))
    return ["config.concurrency must be a number or a dict of limits (\"default\", provider, provider:model or model)"];
  return Object.entries(concurrency as Record<string, unknown>)
    .filter(([, v]) => !(typeof v === "number" && Number.isInteger(v) && v >= 1))
    .map(([k]) => `config.concurrency.${k} must be a whole number >= 1`);
}

function controlProblems(config: RunFileConfig): string[] {
  if (config.control === undefined) return [];
  if (typeof config.control !== "string" || !config.control) return ["config.control must be a socket path (relative to the run file)"];
  const problem = controlProblem(path.resolve(config.base, config.control));
  return problem ? [problem] : [];
}
