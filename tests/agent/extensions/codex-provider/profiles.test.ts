import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { once } from "node:events";
import activate from "../../../../src/agent/extensions/codex-provider/index.js";
import { CodexProfiles } from "../../../../src/agent/extensions/codex-provider/profiles.js";
import type { ExtensionContext } from "../../../../src/shell/host-types.js";

function credentials(accountId: string, access = accountId) {
  return { accountId, access, refresh: "fake", expires: Date.now() + 3600_000 };
}

test("profiles preserve legacy login and reject invalid selection or account replacement", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "profiles-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const profiles = new CodexProfiles(dir);
  profiles.save("default", credentials("a"));
  assert.deepEqual(profiles.names(), ["default"]);
  profiles.save("work", credentials("b"));
  assert.deepEqual(profiles.names(), ["default", "work"]);
  assert.equal(profiles.active(), "default");
  assert.throws(() => profiles.use("../work"));
  assert.throws(() => profiles.use("missing"));
  assert.throws(() => profiles.save("work", credentials("a")));
  profiles.save("work", credentials("b", "renewed"));
  assert.equal(profiles.store("work").load()?.access, "renewed");
  profiles.use("work");
  profiles.store("work").clear();
  assert.equal(profiles.active(), "work");
  assert.equal(profiles.store(profiles.active()).load(), null);
  fs.writeFileSync(path.join(dir, "active.json"), "broken");
  assert.throws(() => profiles.active());
  profiles.use("default");
  assert.equal(profiles.active(), "default");
});

test("sessions pin account, including a 401 retry during /codex-switch", { timeout: 5000 }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "profiles-proxy-"));
  const profiles = new CodexProfiles(dir);
  profiles.save("default", credentials("a"));
  profiles.save("work", credentials("b"));
  const seen: string[] = [];
  const cleanups: Array<() => void> = [];
  let duringRequest: (() => Promise<void>) | undefined;
  const upstream = http.createServer(async (req, res) => {
    req.resume();
    seen.push(req.headers["chatgpt-account-id"] + " " + req.headers.authorization);
    if (duringRequest) {
      const switchNow = duringRequest;
      duringRequest = undefined;
      await switchNow();
      res.writeHead(401).end();
    } else res.writeHead(400).end("fixture");
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  t.after(() => {
    cleanups.forEach(fn => fn());
    upstream.closeAllConnections();
    upstream.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  async function session(profile?: string) {
    let endpoint!: { baseURL: string; apiKey: string };
    const commands = new Map<string, (arg: string) => Promise<void>>();
    await activate({
      call: () => ({ profile }),
      getStoragePath: () => dir,
      getExtensionSettings: (_: string, defaults: object) => ({ ...defaults, models: ["test"],
        upstreamURL: `http://127.0.0.1:${(upstream.address() as {port:number}).port}` }),
      onDispose: (fn: () => void) => cleanups.push(fn),
      registerCommand: (name: string, _: string, fn: (arg: string) => Promise<void>) => commands.set(name, fn),
      agent: { providers: { configure() {}, register(reg: typeof endpoint) { endpoint = reg; return () => {}; } } },
      bus: { emit() {} },
    } as unknown as ExtensionContext);
    return {
      switchTo: commands.get("codex-switch")!,
      async request() {
        const response = await fetch(endpoint.baseURL + "/chat/completions", {
          method: "POST", headers: { authorization: "Bearer " + endpoint.apiKey },
          body: JSON.stringify({ model: "test", messages: [{ role: "user", content: "hello" }] }),
        });
        await response.text();
        return response.status;
      },
    };
  }
  const first = await session();
  profiles.use("work");
  const second = await session();
  const override = await session("default");
  await first.request();
  await second.request();
  await override.request();
  assert.deepEqual(seen, ["a Bearer a", "b Bearer b", "a Bearer a"]);
  duringRequest = async () => {
    profiles.save("work", credentials("b", "rotated"));
    await second.switchTo("default");
  };
  await second.request();
  await second.request();
  assert.deepEqual(seen.slice(3), ["b Bearer b", "b Bearer rotated", "a Bearer a"]);
  assert.equal(profiles.active(), "work");
  profiles.store("default").clear();
  profiles.save("default", credentials("c"));
  assert.equal(await first.request(), 401);
  assert.equal(seen.length, 6);
});
