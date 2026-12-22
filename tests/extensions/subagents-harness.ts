/** Fake extension host for the subagents extension: scripted LLM, stub tools, captured commands. */
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventBus } from "../../src/core/event-bus.js";
import { HandlerRegistry } from "../../src/utils/handler-registry.js";
import type { ToolDefinition, ToolExecutionContext, ToolResult, ToolSchemaView } from "../../src/agent/types.js";
import activate from "../../examples/extensions/subagents/index.js";

export type Message = { role: string; content: string };
export type StreamOpts = { messages: Message[]; tools?: { function: { name: string } }[] };

/** A workflow result without its "(workflow run <id>; log: ...)" footer. */
export const body = (r: { content: unknown }) => String(r.content).split("\n\n(workflow run ")[0];

export const lastUser = (o: { messages: Message[] }) =>
  String([...o.messages].reverse().find((m) => m.role === "user")?.content ?? "");

export interface HarnessOpts {
  /** Streaming subagent turns. */
  reply: (opts: StreamOpts) => Record<string, unknown> | Promise<Record<string, unknown>>;
  /** One-shot completions (schema extraction). */
  invoke?: (messages: Message[]) => string;
  settings?: Record<string, unknown>;
  /** Total tokens reported for each streamed call. */
  usage?: number;
  before?: (h: HandlerRegistry) => void;
}

export function setup(opts: HarnessOpts) {
  const root = mkdtempSync(join(tmpdir(), "subagents-"));
  const project = join(root, "project");
  mkdirSync(join(project, ".agent-sh", "agents"), { recursive: true });
  mkdirSync(join(project, ".agent-sh", "workflows"), { recursive: true });

  const bus = new EventBus();
  const h = new HandlerRegistry();
  const calls: StreamOpts[] = [];
  const invokes: Message[][] = [];
  h.define("cwd", () => project);
  h.define("agent:get-models", () => []);
  const client = {
    model: "stub",
    // provider= runs fork a client per provider; the stub records every call either way.
    fork: () => client,
    stream: async (o: StreamOpts) => {
      calls.push(o);
      const delta = await opts.reply(o);
      const usage = opts.usage ? { prompt_tokens: opts.usage, completion_tokens: 0, total_tokens: opts.usage } : undefined;
      return (async function* () {
        yield { choices: [{ delta }] };
        if (usage) yield { choices: [], usage };
      })();
    },
  };
  h.define("llm:get-client", () => client);
  h.define("llm:invoke", async (messages: Message[]) => {
    invokes.push(messages);
    if (!opts.invoke) throw new Error("no invoke scripted");
    return opts.invoke(messages);
  });

  const tools: ToolDefinition[] = [];
  const schemaAdvisors = new Map<string, (next: () => ToolSchemaView) => ToolSchemaView>();
  const commands = new Map<string, (args: string) => unknown>();
  const producers = new Map<string, () => string | null>();
  const disposers: (() => void)[] = [];
  const skills = new Map<string, string>();
  const register = (t: ToolDefinition) => { tools.push(t); h.define(`tool:${t.name}`, t.execute.bind(t)); };
  for (const name of ["read_file", "grep", "bash"]) {
    register({
      name,
      description: name,
      input_schema: { type: "object", properties: {} },
      execute: async () => ({ content: `${name} ran`, exitCode: 0, isError: false }),
    });
  }

  const ctx = {
    bus,
    define: h.define.bind(h),
    advise: h.advise.bind(h),
    call: h.call.bind(h),
    list: h.list.bind(h),
    hasBase: h.hasBase.bind(h),
    getExtensionSettings: (_ns: string, d: object) => ({ ...d, ...opts.settings }),
    getStoragePath: (ns: string) => { const p = join(root, ns); mkdirSync(p, { recursive: true }); return p; },
    registerCommand: (name: string, _d: string, handler: (args: string) => unknown) => { commands.set(name, handler); },
    onDispose: (fn: () => void) => { disposers.push(fn); },
    agent: {
      registerInstruction: () => {},
      registerSkill: (name: string, _d: string, file: string) => { skills.set(name, file); },
      registerContextProducer: (name: string, fn: () => string | null) => { producers.set(name, fn); return () => producers.delete(name); },
      registerTool: register,
      getTools: () => tools,
      adviseToolSchema: (n: string, a: (next: () => ToolSchemaView) => ToolSchemaView) => { schemaAdvisors.set(n, a); return () => {}; },
    },
  };
  opts.before?.(h);
  activate(ctx as never);

  const tool = (name: string) => tools.find(t => t.name === name)!;
  const exec = (name: string, args: Record<string, unknown>, onChunk?: (c: string) => void, execCtx: ToolExecutionContext = {}): Promise<ToolResult> =>
    tool(name).execute(args, onChunk, execCtx);
  return {
    bus,
    calls,
    invokes,
    h,
    root,
    project,
    run: (args: Record<string, unknown>, onChunk?: (c: string) => void, execCtx?: ToolExecutionContext) => exec("spawn_agent", args, onChunk, execCtx),
    exec,
    command: (name: string, args: string) => commands.get(name)!(args),
    context: (name: string) => producers.get(name)!(),
    skills,
    dispose: () => { for (const fn of disposers) fn(); },
    description: (name = "spawn_agent") => {
      const t = tool(name);
      return schemaAdvisors.get(name)!(() => ({ description: t.description, parameters: t.input_schema })).description;
    },
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}
