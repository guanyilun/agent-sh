/** Live task snapshots (agent:task-update) that frontends render as one row per subagent. */
import test from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TaskSnapshot } from "../../src/agent/events.js";
import { lastUser, setup } from "./subagents-harness.js";

const call = (name: string, args: unknown) => ({ tool_calls: [{ index: 0, id: `${name}${Math.random()}`, function: { name, arguments: JSON.stringify(args) } }] });
const tick = (ms = 50) => new Promise((r) => setTimeout(r, ms));

function collect(s: ReturnType<typeof setup>) {
  const all: TaskSnapshot[] = [];
  s.bus.on("agent:task-update", (t) => { all.push(t); });
  const last = () => [...new Map(all.map((t) => [t.id, t])).values()];
  return { all, last };
}

test("a subagent reports queued, running, its tool calls and tokens, then done, under its tool call", async () => {
  let turn = 0;
  const s = setup({ usage: 100, reply: () => (++turn === 1 ? call("grep", { pattern: "foo" }) : { content: "found it" }) });
  try {
    const tasks = collect(s);
    await s.run({ agent: "scout", task: "look" }, undefined, { toolCallId: "call-1" });
    const statuses = tasks.all.map((t) => t.status);
    assert.equal(statuses[0], "queued");
    assert.ok(statuses.includes("running"));
    assert.ok(tasks.all.some((t) => t.status === "running" && t.activity?.startsWith("grep")));
    const [final] = tasks.last();
    assert.equal(tasks.last().length, 1);
    assert.equal(final!.status, "done");
    assert.equal(final!.label, "scout");
    assert.equal(final!.model, "stub");
    assert.equal(final!.toolCallId, "call-1");
    assert.equal(final!.background, undefined);
    assert.equal(final!.tokens, 200);
    assert.ok(final!.endedAt! >= final!.startedAt);
  } finally { s.cleanup(); }
});

test("parallel tasks get a row each; a failure carries its message; background runs are marked", async () => {
  const s = setup({ reply: (o) => { if (lastUser(o) === "b") throw new Error("endpoint down"); return { content: "ok" }; } });
  try {
    const tasks = collect(s);
    await s.run({ tasks: [{ agent: "scout", task: "a" }, { task: "b" }] }, undefined, { toolCallId: "c2" });
    const rows = tasks.last();
    assert.deepEqual(rows.map((t) => [t.label, t.status]), [["scout", "done"], ["ad-hoc", "failed"]]);
    assert.match(rows[1]!.activity!, /endpoint down/);

    await s.run({ agent: "scout", task: "c", background: true }, undefined, { toolCallId: "c3" });
    await tick();
    const bg = tasks.last().at(-1)!;
    assert.equal(bg.background, true);
    assert.equal(bg.toolCallId, "c3");
    assert.equal(bg.status, "done");
  } finally { s.cleanup(); }
});

test("workflow steps report under the run_workflow call with their labels", async () => {
  const s = setup({ reply: () => ({ content: "ok" }) });
  try {
    const tasks = collect(s);
    writeFileSync(join(s.root, "workflows", "two.ts"),
      'export default async ({ run }) => { await run(null, "one", { label: "planner" }); return run(null, "two", { label: "builder" }); };');
    await s.exec("run_workflow", { name: "two" }, undefined, { toolCallId: "wf-1" });
    assert.deepEqual(tasks.last().map((t) => [t.label, t.status, t.toolCallId]), [["planner", "done", "wf-1"], ["builder", "done", "wf-1"]]);
  } finally { s.cleanup(); }
});

test("each task keeps a transcript that frontends read through agent:task-transcript", async () => {
  let turn = 0;
  const s = setup({ reply: () => (++turn === 1 ? call("grep", { pattern: "foo" }) : { content: "found it" }) });
  try {
    const tasks = collect(s);
    await s.run({ agent: "scout", task: "look" }, undefined, { toolCallId: "c1" });
    const [t] = tasks.last();
    const messages = s.h.call("agent:task-transcript", t!.id) as { role: string; content: string; toolCalls?: { name: string }[] }[];
    assert.deepEqual(messages.map((m) => m.role), ["user", "assistant", "tool", "assistant"]);
    assert.equal(messages[0]!.content.includes("look"), true);
    assert.equal(messages[1]!.toolCalls![0]!.name, "grep");
    assert.equal(messages[2]!.content, "grep ran");
    assert.equal(messages[3]!.content, "found it");
    assert.equal(s.h.call("agent:task-transcript", "nope"), undefined);
  } finally { s.cleanup(); }
});

test("the user can cancel one subagent of a fan-out; the others finish", async () => {
  let release!: () => void;
  const held = new Promise<void>((r) => { release = r; });
  const s = setup({ reply: async (o) => { if (lastUser(o) === "slow") await held; return { content: `did ${lastUser(o)}` }; } });
  try {
    const tasks = collect(s);
    const run = s.run({ tasks: [{ task: "slow" }, { agent: "scout", task: "quick" }] }, undefined, { toolCallId: "c" });
    await tick();
    const slow = tasks.last().find((t) => t.label === "ad-hoc")!;
    assert.equal(s.h.call("agent:task-cancel", slow.id), true);
    release();
    const r = await run;
    assert.match(String(r.content), /1 done, 1 failed/);
    assert.match(String(r.content), /cancelled by the user/);
    assert.match(String(r.content), /did quick/);
    assert.deepEqual(tasks.last().map((t) => t.status), ["cancelled", "done"]);
    // finished: nothing left to cancel or steer
    assert.equal(s.h.call("agent:task-cancel", slow.id), false);
    assert.equal(s.h.call("agent:task-steer", slow.id, "hi"), false);
  } finally { s.cleanup(); }
});

test("a steer from the user reaches the running subagent between tool rounds", async () => {
  let turn = 0;
  let steered!: () => void;
  const waitSteer = new Promise<void>((r) => { steered = r; });
  const seen: string[] = [];
  const s = setup({ reply: async (o) => {
    seen.push(o.messages.map((m) => String(m.content)).join("\n"));
    if (++turn === 1) { await waitSteer; return call("grep", { pattern: "x" }); }
    return { content: "ok" };
  } });
  try {
    const tasks = collect(s);
    const run = s.run({ agent: "scout", task: "look" }, undefined, { toolCallId: "c" });
    await tick();
    assert.equal(s.h.call("agent:task-steer", tasks.last()[0]!.id, "check the tests too"), true);
    steered();
    await run;
    assert.match(seen[1]!, /check the tests too/);
  } finally { s.cleanup(); }
});

test("a workflow step can be steered and cancelled by the user", async () => {
  let release!: () => void;
  const held = new Promise<void>((r) => { release = r; });
  let turn = 0;
  const seen: string[] = [];
  const s = setup({ reply: async (o) => {
    seen.push(o.messages.map((m) => String(m.content)).join("\n"));
    if (++turn === 1) { await held; return call("grep", { pattern: "x" }); }
    return { content: "ok" };
  } });
  try {
    const tasks = collect(s);
    writeFileSync(join(s.root, "workflows", "one.ts"), 'export default async ({ run }) => run(null, "work", { label: "worker" });');
    const r1 = s.exec("run_workflow", { name: "one" }, undefined, { toolCallId: "w" });
    await tick();
    assert.equal(s.h.call("agent:task-steer", tasks.last()[0]!.id, "mind the edge case"), true);
    release();
    await r1;
    assert.match(seen[1]!, /mind the edge case/);

    turn = 0;
    let release2!: () => void;
    const held2 = new Promise<void>((r) => { release2 = r; });
    const s2 = setup({ reply: async () => { await held2; return { content: "late" }; } });
    try {
      const t2 = collect(s2);
      writeFileSync(join(s2.root, "workflows", "one.ts"), 'export default async ({ run }) => run(null, "work", { label: "worker" });');
      const r2 = s2.exec("run_workflow", { name: "one" }, undefined, { toolCallId: "w2" });
      await tick();
      s2.h.call("agent:task-cancel", t2.last()[0]!.id);
      release2();
      const out = await r2;
      assert.equal(out.isError, true);
      assert.match(String(out.content), /cancelled by the user/);
    } finally { s2.cleanup(); }
  } finally { s.cleanup(); }
});
