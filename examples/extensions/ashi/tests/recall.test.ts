import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionStore } from "agent-sh/session-store";
import { createRecallTool, registerRecall } from "../src/recall.js";
import { buildLiveBranch } from "../src/compaction.js";

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "ashi-recall-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "history.jsonl");
  return { dir, file, store: new SessionStore(file, { create: { cwd: dir, sessionId: "test" } }) };
}

test("agent prompt and registered recall tool recover truncated text after restart", async t => {
  const { dir, file, store } = fixture(t);
  process.env.AGENT_SH_HOME = dir;
  process.env.AGENT_SH_SKIP_SHELL_ENV = "1";
  const { createCore } = await import("agent-sh/core");
  const { default: agentBackend } = await import("agent-sh/agent");
  const original = "x".repeat(12500) + "Exact [value] 42";
  const [id, kept] = await store.appendMessages([
    { role: "user", content: original }, { role: "assistant", content: "done" },
  ]);
  await store.appendCompaction(kept!, 4000);
  const reopened = new SessionStore(file);
  const summary = String(buildLiveBranch(reopened).messages[0].content);
  assert.ok(summary.includes(`[${id}]`));
  assert.match(summary, /conversation_recall/);
  assert.doesNotMatch(summary, /Exact/);

  const core = createCore({} as never);
  t.after(() => core.kill());
  const ctx = core.extensionContext({ quit() {} });
  agentBackend(ctx);
  registerRecall(ctx, () => reopened);
  ctx.agent!.providers.register({ id: "test", apiKey: "k", baseURL: "http://localhost", defaultModel: "m", models: [{ id: "m" }] });
  core.bus.emit("core:extensions-loaded", { names: [] });
  await core.activateBackend("ash");
  assert.match(String(ctx.call("system-prompt:build")), /use conversation_recall before guessing/);
  const tool = ctx.agent!.getTools().find(t => t.name === "conversation_recall")!;
  const result = await tool.execute({ action: "search", query: "[VALUE]" });
  assert.ok(String(result.content).includes(`[${id}]`));
  const first = await tool.execute({ action: "expand", turn_id: id });
  assert.match(String(first.content), /offset=12000/);
  const next = await tool.execute({ action: "expand", turn_id: id, offset: 12000 });
  const body = (s: unknown) => String(s).split("\n").slice(1).join("\n");
  assert.equal(body(first.content) + body(next.content), original);
});

test("recall follows branch and session switches, including with a custom summary", async t => {
  const { store } = fixture(t);
  let current = store;
  const tool = createRecallTool(() => current);
  const [root, other] = await store.appendMessages([
    { role: "user", content: "shared" }, { role: "assistant", content: "sibling" },
  ]);
  store.setActiveLeaf(root!);
  await store.appendShellExchange({ command: "private", output: "private", private: true, exitCode: 0 });
  const [tail] = await store.appendMessages([{ role: "assistant", content: "tail" }]);
  await store.appendCompaction(tail!, 1000, "custom");
  assert.match(String(buildLiveBranch(store).messages[0].content), /custom.*conversation_recall/s);
  const page = await tool.execute({ action: "browse", limit: 1 });
  assert.match(String(page.content), /tail.*offset=1/s);
  const older = await tool.execute({ action: "browse", offset: 1 });
  assert.equal(older.content, `[${root}] user: shared`);
  assert.equal((await tool.execute({ action: "expand", turn_id: other })).isError, true);
  assert.doesNotMatch(String((await tool.execute({ action: "search", query: "sibling" })).content), /sibling/);
  store.setActiveLeaf(other!);
  assert.match(String((await tool.execute({ action: "expand", turn_id: other })).content), /sibling/);
  current = fixture(t).store;
  assert.equal((await tool.execute({ action: "expand", turn_id: other })).isError, true);
  assert.equal((await tool.execute({ action: "search" })).isError, true);
  assert.equal((await tool.execute({ action: "browse", offset: -1 })).isError, true);
});
