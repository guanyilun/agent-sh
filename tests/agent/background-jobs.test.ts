import test from "node:test";
import assert from "node:assert/strict";
import { createCore } from "../../src/core/index.js";
import { EventBus } from "../../src/core/event-bus.js";
import { HandlerRegistry } from "../../src/utils/handler-registry.js";
import { attachAgentSurface } from "../../src/agent/surface.js";
import { AgentLoop } from "../../src/agent/agent-loop.js";
import type { LlmClient } from "../../src/agent/llm-client.js";
import type { ToolDefinition } from "../../src/agent/types.js";
import { ensureBackgroundJobs, JOBS_TOOL } from "../../src/agent/background-jobs.js";
import { createBackgroundCommands } from "../../src/agent/background-commands.js";
import { createBashTool } from "../../src/agent/tools/bash.js";
import { findBash } from "../../src/utils/executor.js";

const skip = findBash() === null ? "bash not available" : false;
const tick = (ms = 150) => new Promise((r) => setTimeout(r, ms));

function host() {
  const core = createCore({});
  const ctx = core.extensionContext({ quit: () => {} });
  const surface = attachAgentSurface(ctx);
  const getCwd = () => process.cwd();
  const getEnv = () => ({ ...process.env }) as Record<string, string>;
  const jobs = ensureBackgroundJobs(ctx, surface);
  const bash = createBashTool({ getCwd, getEnv, bus: ctx.bus, background: createBackgroundCommands(jobs, { getCwd, getEnv }) });
  const jobsTool = surface.getTools().find((t) => t.name === JOBS_TOOL)!;
  const steers: string[] = [];
  ctx.bus.on("agent:steer", ({ text }) => { steers.push(text); });
  const nextSteer = () => new Promise<string>((resolve) => {
    ctx.bus.on("agent:steer", ({ text }) => resolve(text));
  });
  return { ctx, surface, jobs, bash, jobsTool, steers, nextSteer };
}

test("bash advertises run_in_background only when background commands are wired", () => {
  const props = (t: ReturnType<typeof createBashTool>) =>
    Object.keys((t.input_schema as { properties: Record<string, unknown> }).properties);
  const core = createCore({});
  const bus = core.extensionContext({ quit: () => {} }).bus;
  assert.ok(!props(createBashTool({ getCwd: () => ".", getEnv: () => ({}), bus })).includes("run_in_background"));
  assert.ok(props(host().bash).includes("run_in_background"));
});

test("the job service is created once and shared", () => {
  const { ctx, surface, jobs } = host();
  assert.equal(ensureBackgroundJobs(ctx, surface), jobs);
});

test("a background command returns at once, then wakes the agent with its result", { skip }, async () => {
  const { ctx, bash, jobsTool, nextSteer } = host();
  const counts: number[] = [];
  ctx.bus.on("agent:jobs-changed", ({ running }) => { counts.push(running); });
  const woke = nextSteer();
  const started = await bash.execute({ command: "echo first; sleep 0.3; echo second", run_in_background: true });
  assert.match(started.content as string, /Started background job #1/);
  assert.equal(ctx.bus.emitPipe("agent:pending-work", { count: 0 }).count, 1);

  const sofar = await jobsTool.execute({ action: "output", id: 1 });
  assert.match(sofar.content as string, /Not finished/);

  assert.match(await woke, /Finished: #1 \$ echo first.*\(done\)/);
  const out = await jobsTool.execute({ action: "output", id: 1 });
  assert.match(out.content as string, /exit code 0/);
  assert.match(out.content as string, /first\s+second/);
  assert.equal(ctx.bus.emitPipe("agent:pending-work", { count: 0 }).count, 0);
  assert.equal(counts[0], 1);
  assert.equal(counts.at(-1), 0);
});

test("a failing background command is reported as failed", { skip }, async () => {
  const { bash, nextSteer } = host();
  const woke = nextSteer();
  await bash.execute({ command: "exit 3", run_in_background: true });
  assert.match(await woke, /\(failed\)/);
});

test("wait blocks until the job finishes and cancel stops a running one", { skip }, async () => {
  const { bash, jobsTool } = host();
  await bash.execute({ command: "sleep 0.2; echo ok", run_in_background: true });
  const waited = await jobsTool.execute({ action: "wait", id: 1, timeoutSeconds: 5 });
  assert.match(waited.content as string, /#1 .* done/);

  await bash.execute({ command: "sleep 30", run_in_background: true });
  const cancelled = await jobsTool.execute({ action: "cancel", id: 2 });
  assert.match(cancelled.content as string, /Cancelled #2/);
  const list = await jobsTool.execute({ action: "list" });
  assert.match(list.content as string, /#2 .*cancelled/);
});

test("the agent is not woken while it is busy, or at all with wake off", { skip }, async () => {
  const { ctx, jobs, bash, steers } = host();
  ctx.bus.emit("agent:processing-start", {});
  await bash.execute({ command: "true", run_in_background: true });
  await tick(400);
  assert.equal(steers.length, 0);
  const woke = new Promise<void>((resolve) => ctx.bus.on("agent:steer", () => resolve()));
  ctx.bus.emit("agent:processing-done", {});
  await woke;

  jobs.setWake(false);
  const infos: string[] = [];
  ctx.bus.on("ui:info", ({ message }) => { infos.push(message); });
  await bash.execute({ command: "true", run_in_background: true });
  await tick(400);
  assert.equal(steers.length, 1);
  assert.match(infos.join("\n"), /Background job #2 .* done; the agent sees it on your next message/);
});

/** An agent loop whose one tool blocks until released, with the job service wired in. */
function loopHarness() {
  const handlers = new HandlerRegistry();
  const bus = new EventBus();
  handlers.define("cwd", () => "/tmp");
  handlers.define("dynamic-context:build", () => "");
  handlers.define("agent:file-read-cache", () => new Map());
  handlers.define("config:settings", () => ({ get: () => ({ toolMode: "api", autoCompact: false, thinkingLevel: "off" }) }));
  const tools: ToolDefinition[] = [];
  const jobs = ensureBackgroundJobs({
    bus, call: handlers.call.bind(handlers), define: handlers.define.bind(handlers),
    hasBase: handlers.hasBase.bind(handlers), onDispose: () => {},
  }, { registerTool: (t) => { tools.push(t); }, registerContextProducer: () => () => {} });

  const requests: unknown[] = [];
  const llmClient = {
    model: "fake",
    async stream(request: unknown) {
      requests.push(request);
      const calls = requests.length === 1
        ? [{ index: 0, id: "call-1", type: "function", function: { name: "slow", arguments: "{}" } }]
        : undefined;
      return (async function* () {
        yield { choices: [{ delta: { content: calls ? "" : "done", tool_calls: calls } }] };
        yield { choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } };
      })();
    },
  } as unknown as LlmClient;
  const loop = new AgentLoop({ handlers, bus, llmClient });
  // Only a wired loop (the user's agent) listens for agent:tool-detach.
  loop.wire();

  let release!: (text: string) => void;
  const released = new Promise<string>((r) => { release = r; });
  let toolSignal: AbortSignal | undefined;
  loop.registerTool({
    name: "slow", description: "slow", input_schema: {}, formatCall: () => "$ make test",
    execute: async (_args, onChunk, ctx) => {
      toolSignal = ctx?.signal;
      onChunk?.("building…\n");
      const text = await released;
      onChunk?.("still going\n");
      return { content: text, exitCode: 0, isError: false };
    },
  });
  return { loop, bus, jobs, tools, release, signal: () => toolSignal };
}

test("a running call moved to the background ends the turn and finishes as a job", async () => {
  const h = loopHarness();
  const completed: string[] = [];
  h.bus.on("agent:tool-started", ({ toolCallId }) => { setTimeout(() => h.bus.emit("agent:tool-detach", { toolCallId }), 20); });
  h.bus.on("agent:tool-completed", ({ resultDisplay }) => { completed.push(resultDisplay?.summary ?? ""); });

  const result = await h.loop.run("go", { systemPrompt: "s", dynamicContext: "" });
  assert.equal(result.finalText, "done");
  const toolMsg = result.messages.find((m) => m.role === "tool");
  assert.match(String(toolMsg?.content), /moved this call to the background as job #1/);
  assert.deepEqual(completed, ["moved to background #1"]);

  const [job] = h.jobs.list();
  assert.equal(job.label, "$ make test");
  assert.equal(job.status, "running");
  assert.equal(h.signal()?.aborted, false);

  h.release("tests passed");
  await tick(20);
  assert.equal(job.status, "done");
  assert.equal(job.result, "tests passed");
  assert.equal(job.lastProgress, "still going");
  await h.loop.dispose();
});

test("cancelling a moved call's job aborts the call", async () => {
  const h = loopHarness();
  h.bus.on("agent:tool-started", () => { setTimeout(() => h.bus.emit("agent:tool-detach", {}), 20); });
  await h.loop.run("go", { systemPrompt: "s", dynamicContext: "" });
  const jobsTool = h.tools.find((t) => t.name === JOBS_TOOL)!;
  await jobsTool.execute({ action: "cancel", id: 1 });
  assert.equal(h.signal()?.aborted, true);
  h.release("late");
  await h.loop.dispose();
});

test("the service exposes a job's output so far, and cancels by number", { skip }, async () => {
  const { jobs, bash } = host();
  await bash.execute({ command: "echo hello; sleep 30", run_in_background: true });
  await tick(300);
  assert.match(jobs.peek(1), /hello/);
  assert.equal(jobs.get(1)?.status, "running");
  assert.equal(jobs.cancel(1), true);
  assert.equal(jobs.get(1)?.status, "cancelled");
  assert.equal(jobs.cancel(1), false);
  assert.equal(jobs.cancel(99), false);
});
