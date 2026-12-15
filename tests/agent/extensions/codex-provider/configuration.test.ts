import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as http from "node:http";
import { once } from "node:events";
import activate from "../../../../src/agent/extensions/codex-provider/index.js";
import type { ExtensionContext } from "../../../../src/shell/host-types.js";

test("built-in activation honors configured header deadlines", { timeout: 5000 }, async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "codex-config-"));
  await fs.writeFile(path.join(dir, "auth.json"), JSON.stringify({ access: "fake", refresh: "fake", accountId: "fake", expires: Date.now() + 3600000 }));
  let calls = 0;
  const upstream = http.createServer(req => { calls++; req.resume(); });
  upstream.listen(0, "127.0.0.1"); await once(upstream, "listening");
  const cleanups: Array<() => void> = [];
  let registration: { apiKey: string; baseURL: string } | undefined;
  t.after(async () => {
    cleanups.forEach(close => close());
    upstream.closeAllConnections();
    await new Promise<void>(resolve => upstream.close(() => resolve()));
    await fs.rm(dir, { recursive: true, force: true });
  });
  await activate({
    getExtensionSettings: (_name: string, defaults: object) => ({ ...defaults, models: ["test-model"], headersTimeoutMs: 80,
      upstreamURL: `http://127.0.0.1:${(upstream.address() as { port: number }).port}/responses` }),
    getStoragePath: () => dir,
    onDispose: (fn: () => void) => cleanups.push(fn),
    agent: { providers: { configure() {}, register: (reg: typeof registration) => { registration = reg; return () => {}; } } },
    registerCommand() {}, bus: { emit() {} },
  } as unknown as ExtensionContext);
  assert(registration);
  const response = await fetch(registration.baseURL + "/chat/completions", {
    method: "POST", headers: { authorization: `Bearer ${registration.apiKey}`, "content-type": "application/json" },
    body: JSON.stringify({ model: "test-model", messages: [{ role: "user", content: "hello" }], stream: true }),
    signal: AbortSignal.timeout(1000),
  });
  assert.equal(response.status, 200);
  assert.match(await response.text(), /waiting for response headers after 0.08s/);
  assert.equal(calls, 1);
});

test("device login displays the code and stops polling on retry, logout and disposal", { timeout: 5000 }, async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "codex-device-command-"));
  const commands = new Map<string, (args: string) => Promise<void>>();
  const cleanups: Array<() => void> = [];
  const messages: string[] = [];
  const polls: AbortSignal[] = [];
  t.after(async () => {
    cleanups.forEach(close => close());
    await fs.rm(dir, { recursive: true, force: true });
  });
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (url.endsWith("/deviceauth/usercode")) {
      return Response.json({ user_code: "TEST-CODE", device_auth_id: "private-id", interval: "60" });
    }
    assert.ok(url.endsWith("/deviceauth/token"));
    polls.push(init.signal!);
    return new Response("", { status: 403 });
  });
  await activate({
    getExtensionSettings: (_: string, defaults: object) => ({ ...defaults, models: ["test-model"] }),
    getStoragePath: () => dir,
    onDispose: (fn: () => void) => cleanups.push(fn),
    agent: { providers: { configure() {} } },
    registerCommand: (name: string, _: string, fn: (args: string) => Promise<void>) => commands.set(name, fn),
    bus: { emit: (_: string, event: { message: string }) => messages.push(event.message) },
  } as unknown as ExtensionContext);
  const start = async () => {
    const i = polls.length;
    await commands.get("codex-login")!("--device");
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(polls.length, i + 1);
    assert.equal(polls[i].aborted, false);
    return polls[i];
  };
  const first = await start();
  assert.match(messages[0], /https:\/\/auth.openai.com\/codex\/device.*TEST-CODE/);
  const second = await start();
  assert.ok(first.aborted);
  await commands.get("codex-logout")!("");
  assert.ok(second.aborted);
  const third = await start();
  cleanups.splice(0).forEach(close => close());
  assert.ok(third.aborted);
  await new Promise(resolve => setImmediate(resolve));
  assert.doesNotMatch(messages.join(" "), /private-id|cancelled|failed/i);
  assert.deepEqual(await fs.readdir(dir), []);
});
