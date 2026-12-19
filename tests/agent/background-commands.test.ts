import test from "node:test";
import assert from "node:assert/strict";
import { createCore } from "../../src/core/index.js";
import { attachAgentSurface } from "../../src/agent/surface.js";
import { activateBackgroundCommands, BASH_JOBS_TOOL } from "../../src/agent/background-commands.js";
import { createBashTool } from "../../src/agent/tools/bash.js";
import { findBash } from "../../src/utils/executor.js";

const skip = findBash() === null ? "bash not available" : false;

function host() {
  const core = createCore({});
  const ctx = core.extensionContext({ quit: () => {} });
  const surface = attachAgentSurface(ctx);
  const getCwd = () => process.cwd();
  const getEnv = () => ({ ...process.env }) as Record<string, string>;
  const background = activateBackgroundCommands(ctx, surface, { getCwd, getEnv });
  const bash = createBashTool({ getCwd, getEnv, bus: ctx.bus, background });
  const jobsTool = surface.getTools().find((t) => t.name === BASH_JOBS_TOOL)!;
  const steers: string[] = [];
  ctx.bus.on("agent:steer", ({ text }) => { steers.push(text); });
  const nextSteer = () => new Promise<string>((resolve) => {
    ctx.bus.on("agent:steer", ({ text }) => resolve(text));
  });
  return { ctx, bash, jobsTool, steers, nextSteer };
}

test("bash advertises run_in_background only when background commands are wired", () => {
  const props = (t: ReturnType<typeof createBashTool>) =>
    Object.keys((t.input_schema as { properties: Record<string, unknown> }).properties);
  const core = createCore({});
  const bus = core.extensionContext({ quit: () => {} }).bus;
  assert.ok(!props(createBashTool({ getCwd: () => ".", getEnv: () => ({}), bus })).includes("run_in_background"));
  assert.ok(props(host().bash).includes("run_in_background"));
});

test("a background command returns at once, then wakes the agent with its result", { skip }, async () => {
  const { ctx, bash, jobsTool, nextSteer } = host();
  const woke = nextSteer();
  const started = await bash.execute({ command: "echo first; sleep 0.3; echo second", run_in_background: true });
  assert.match(started.content, /Started background job #1/);
  assert.equal(ctx.bus.emitPipe("agent:pending-work", { count: 0 }).count, 1);

  assert.match(await woke, /Finished: #1 \$ echo first.*\(done\)/);
  const out = await jobsTool.execute({ action: "output", id: 1 });
  assert.match(out.content, /exit code 0/);
  assert.match(out.content, /first\s+second/);
  assert.equal(ctx.bus.emitPipe("agent:pending-work", { count: 0 }).count, 0);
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
  assert.match(waited.content, /#1 .* done/);

  await bash.execute({ command: "sleep 30", run_in_background: true });
  const cancelled = await jobsTool.execute({ action: "cancel", id: 2 });
  assert.match(cancelled.content, /Cancelled #2/);
  const list = await jobsTool.execute({ action: "list" });
  assert.match(list.content, /#2 .*cancelled/);
});

test("the agent is not woken while it is busy", { skip }, async () => {
  const { ctx, bash, steers } = host();
  ctx.bus.emit("agent:processing-start", {});
  await bash.execute({ command: "true", run_in_background: true });
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(steers.length, 0);
  const woke = new Promise<void>((resolve) => ctx.bus.on("agent:steer", () => resolve()));
  ctx.bus.emit("agent:processing-done", {});
  await woke;
});
