import test from "node:test";
import assert from "node:assert/strict";
import { createPiTuiRenderer } from "../src/renderers/pi-tui/index.js";
import { ToolSegment } from "../src/chat/tool-segment.js";
import { registerDefaultSchemaRenderers } from "../src/default-schema-renderers.js";
import { formatElapsed, formatTaskRow, formatTaskRows, formatTaskSummary, formatTokens, type TaskSnapshot } from "../src/task-rows.js";
import type { RenderNode } from "../src/renderer.js";
import type { RenderModel } from "../src/schema.js";
import type { ExtensionContext } from "agent-sh/types";

const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "").replace(/\x1b\]133;[A-C]\x07/g, "").replace(/\s+$/, "");
const lines = (node: RenderNode, width = 80) => (node as unknown as { render(w: number): string[] }).render(width).map(strip);

const NOW = 1_000_000;
const task = (over: Partial<TaskSnapshot>): TaskSnapshot =>
  ({ id: "t1", label: "critic", model: "sonnet", status: "running", tokens: 0, startedAt: NOW - 41_000, ...over });

test("tokens and elapsed read compactly", () => {
  assert.deepEqual([999, 1234, 45_600, 2_300_000].map(formatTokens), ["999", "1.2k", "46k", "2.3M"]);
  assert.deepEqual([41_000, 123_000].map(formatElapsed), ["41s", "2m03s"]);
});

test("a row shows status, label, model, activity, tokens and time, clipping the activity to fit", () => {
  const t = task({ activity: "grep: needle in src/", tokens: 12_000 });
  assert.equal(strip(formatTaskRow(t, 80, NOW)), "⧗ critic  sonnet  grep: needle in src/  12k tok · 41s");
  assert.equal(strip(formatTaskRow(t, 48, NOW)), "⧗ critic  sonnet  grep: needle i…  12k tok · 41s");
  // too little room for a useful activity: drop it, then the model
  assert.equal(strip(formatTaskRow(t, 40, NOW)), "⧗ critic  sonnet  12k tok · 41s");
  assert.equal(strip(formatTaskRow(t, 28, NOW)), "⧗ critic  12k tok · 41s");
  assert.equal(strip(formatTaskRow(task({ status: "queued" }), 80, NOW)), "○ critic  sonnet  queued");
  assert.equal(strip(formatTaskRow(task({ status: "done", endedAt: NOW - 1_000 }), 80, NOW)), "✓ critic  sonnet  40s");
});

test("many finished rows fold into a count; live ones always show", () => {
  const ended = Array.from({ length: 12 }, (_, i) => task({ id: `d${i}`, label: `a${i}`, status: "done", endedAt: NOW }));
  const rows = formatTaskRows([...ended, task({ id: "live" })], 80, false, NOW).map(strip);
  assert.equal(rows.length, 9);
  assert.equal(rows[0], "… 5 earlier finished");
  assert.match(rows.at(-1)!, /^⧗ critic/);
  assert.equal(formatTaskRows([...ended, task({ id: "live" })], 80, true, NOW).length, 13);
  assert.equal(formatTaskSummary([...ended.slice(0, 2), task({ status: "failed", tokens: 1500 })]), "3 agents · 2 done · 1 failed · 1.5k tok");
});

function bashModel(): RenderModel<unknown> {
  const handlers = new Map<string, (a: unknown) => unknown>();
  const ctx = {
    define: (n: string, f: (a: unknown) => unknown) => handlers.set(n, f),
    call: (n: string, a?: unknown) => handlers.get(n)?.(a),
    list: () => [...handlers.keys()],
  } as unknown as ExtensionContext;
  registerDefaultSchemaRenderers(ctx);
  return ctx.call("ashi:render-tool:default") as RenderModel<unknown>;
}

test("a tool block shows task rows instead of the progress log, folds them to a summary, and expands to both", () => {
  const renderer = createPiTuiRenderer();
  const env = { width: 80, mode: "preview" as const, previewLines: 5 };
  const result = renderer.mountToolResult(bashModel(), { toolCallId: "rows-1", name: "spawn_agent", title: "spawn_agent" }, env);
  result.appendChunk("[1 scout] grep: x\n");
  result.setTasks!([task({ id: "a", label: "scout", activity: "grep: x" }), task({ id: "b", label: "critic", status: "queued" })]);
  let out = lines(result.node);
  assert.equal(out.length, 2);
  assert.match(out[0]!, /^ └ ⧗ scout {2}sonnet {2}grep: x/);
  assert.match(out[1]!, /^ {3}○ critic {2}sonnet {2}queued$/);

  const done = (id: string, label: string) => task({ id, label, status: "done", tokens: 2000, endedAt: Date.now() });
  result.setTasks!([done("a", "scout"), done("b", "critic")]);
  result.finalize({ exitCode: 0 });
  assert.deepEqual(lines(result.node), [" └ 2 agents · 2 done · 4.0k tok"]);

  result.setExpanded(true);
  out = lines(result.node);
  assert.match(out[0]!, /^ └ ✓ scout/);
  assert.match(out[1]!, /^ {3}✓ critic/);
  assert.equal(out[2], "   [1 scout] grep: x");
});

test("a single finished subagent keeps its row rather than a summary", () => {
  const renderer = createPiTuiRenderer();
  const env = { width: 80, mode: "preview" as const, previewLines: 5 };
  const result = renderer.mountToolResult(bashModel(), { toolCallId: "rows-2", name: "spawn_agent", title: "spawn_agent" }, env);
  result.setTasks!([task({ status: "done", endedAt: Date.now() })]);
  result.finalize({ exitCode: 0 });
  assert.match(lines(result.node)[0]!, /^ └ ✓ critic {2}sonnet/);
});

test("compact segments show the latest call's live rows until it completes", () => {
  const seg = new ToolSegment(createPiTuiRenderer());
  seg.addCall("1", "execute", "spawn_agent", "2 parallel: scout, critic");
  seg.setTasks("1", [task({ id: "a", label: "scout" }), task({ id: "b", label: "critic", status: "queued" })]);
  const out = lines(seg.node);
  assert.equal(out.length, 5);
  assert.match(out[3]!, /^ {5}⧗ scout/);
  assert.match(out[4]!, /^ {5}○ critic/);
  seg.complete("1", 0);
  assert.equal(lines(seg.node).length, 3);
});

test("a transcript shows the task, prose, each tool call by its telling argument, and the head of each result", async () => {
  const { formatTaskTranscript, describeArgs } = await import("../src/task-transcript.js");
  assert.equal(describeArgs('{"pattern":"needle","path":"src"}'), "src");
  assert.equal(describeArgs('{"command":"make   test"}'), "make test");
  assert.equal(describeArgs("not json"), "not json");
  const out = formatTaskTranscript(task({ status: "done", endedAt: NOW }), [
    { role: "user", content: "find the bug" },
    { role: "assistant", content: "Looking.", toolCalls: [{ name: "bash", arguments: '{"command":"grep -n x a.ts"}' }] },
    { role: "tool", content: "1: x\n2: x\n3: x\n4: x\n5: x", toolName: "bash" },
    { role: "tool", content: "boom", toolName: "read", isError: true },
    { role: "assistant", content: "It is on line 3." },
  ], 80).map(strip);
  assert.match(out[0]!, /^✓ critic {2}sonnet/);
  assert.deepEqual(out.slice(1), [
    "task › find the bug",
    "",
    "Looking.",
    "▸ bash grep -n x a.ts",
    "  └ 1: x",
    "    2: x",
    "    3: x",
    "    … 2 more lines",
    "  └ boom",
    "",
    "It is on line 3.",
  ]);
  assert.match(formatTaskTranscript(task({}), [], 80).map(strip).join("\n"), /no messages yet[\s\S]*still running/);
});
