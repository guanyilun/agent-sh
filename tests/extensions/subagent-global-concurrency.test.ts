/** Global concurrency: a provider's limit shared by every workflow process through lock files. */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { GlobalSlots } from "../../examples/extensions/subagents/global-slots.js";

const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));

test("keyFor matches provider:model, then provider, then model", () => {
  const slots = new GlobalSlots("/x", { "provider-a": 4, "provider-b:model-x": 2 });
  assert.equal(slots.keyFor("provider-a", "some/model"), "provider-a");
  assert.equal(slots.keyFor("provider-b", "model-x"), "provider-b:model-x");
  assert.equal(slots.keyFor("provider-b", "model-y"), undefined);
});

test("two instances (two processes' worth) share the limit; a release frees a slot", async () => {
  const dir = mkdtempSync(join(tmpdir(), "slots-"));
  const a = new GlobalSlots(dir, { "provider-a": 2 }, 10);
  const b = new GlobalSlots(dir, { "provider-a": 2 }, 10);
  const r1 = await a.acquire("provider-a");
  const r2 = await b.acquire("provider-a");
  let third = false;
  const p = a.acquire("provider-a").then((r) => { third = true; return r; });
  await tick(80);
  assert.equal(third, false, "a third call waits while two slots are held");
  r1();
  const r3 = await p;
  assert.equal(third, true);
  r2(); r3();
  assert.deepEqual(readdirSync(join(dir, "provider-a")), []);
});

test("a lock of a dead process on this host, or one not refreshed in time, is taken over", async () => {
  const dir = mkdtempSync(join(tmpdir(), "slots-"));
  const folder = join(dir, "provider-a");
  const slots = new GlobalSlots(dir, { "provider-a": 1 }, 10, 200);
  await slots.acquire("provider-a").then((r) => r());
  writeFileSync(join(folder, "0.lock"), `${hostname()} 999999999 x\n`);
  const r = await slots.acquire("provider-a");
  r();
  writeFileSync(join(folder, "0.lock"), `other-node 123 x\n`);
  const old = new Date(Date.now() - 10_000);
  utimesSync(join(folder, "0.lock"), old, old);
  const r2 = await slots.acquire("provider-a");
  r2();
});

test("acquire rejects when the call is cancelled while waiting", async () => {
  const dir = mkdtempSync(join(tmpdir(), "slots-"));
  const slots = new GlobalSlots(dir, { "provider-a": 1 }, 10);
  const held = await slots.acquire("provider-a");
  const ctl = new AbortController();
  const p = slots.acquire("provider-a", ctl.signal);
  ctl.abort();
  await assert.rejects(p, /cancelled/);
  held();
});

test("an unwritable slot directory is reported (at launch), and nothing configured needs no directory", () => {
  const dir = mkdtempSync(join(tmpdir(), "slots-"));
  const blocker = join(dir, "file");
  writeFileSync(blocker, "");
  assert.match(new GlobalSlots(join(blocker, "slots"), { "provider-a": 2 }).writableProblem(), /cannot write slot files/);
  assert.equal(new GlobalSlots(join(blocker, "slots"), {}).writableProblem(), "");
  assert.equal(new GlobalSlots(join(dir, "slots"), { "provider-a": 2 }).writableProblem(), "");
});
