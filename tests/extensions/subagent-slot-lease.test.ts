/** A subagent gives its concurrency slots back while its tools run long, and takes them again before its next call. */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Semaphore } from "../../examples/extensions/subagents/semaphore.js";
import { GlobalSlots } from "../../examples/extensions/subagents/global-slots.js";
import { SlotLease } from "../../examples/extensions/subagents/slot-lease.js";

const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));

function lease(sem: Semaphore, after: number, global?: GlobalSlots) {
  return new SlotLease({
    acquireRun: (front) => sem.acquire(front),
    releaseRun: () => sem.release(),
    acquireGlobal: async () => (global ? await global.acquire("provider-a") : undefined),
  }, after);
}

test("a long tool call frees the slot for a waiting agent; the first agent waits for a slot before going on", async () => {
  const sem = new Semaphore(1);
  const a = lease(sem, 20);
  await a.take(false);
  const b = lease(sem, 20);
  let bStarted = false;
  const bTake = b.take(false).then(() => { bStarted = true; });
  let finishTool!: () => void;
  const toolDone = new Promise<void>((r) => { finishTool = r; });
  let aBack = false;
  const aTool = a.during(() => toolDone).then(() => { aBack = true; });
  await tick(60);
  assert.equal(bStarted, true, "the waiting agent starts once the tool has run past the threshold");
  finishTool();
  await tick(30);
  assert.equal(aBack, false, "the tool's agent waits while its slot is taken");
  b.close();
  await aTool;
  assert.equal(aBack, true);
  assert.equal(a.released, 1);
  a.close();
  await bTake;
});

test("a short tool call keeps the slot", async () => {
  const sem = new Semaphore(1);
  const a = lease(sem, 200);
  await a.take(false);
  await a.during(async () => { await tick(10); return 1; });
  assert.equal(a.released, 0);
  let other = false;
  const p = sem.acquire().then(() => { other = true; });
  await tick(20);
  assert.equal(other, false, "the slot is still held");
  a.close();
  await p;
});

test("parallel tool calls give the slot back once and take it back after the last returns", async () => {
  const sem = new Semaphore(1);
  const a = lease(sem, 10);
  await a.take(false);
  const t1 = a.during(async () => { await tick(40); });
  const t2 = a.during(async () => { await tick(80); });
  await tick(25);
  let free = false;
  await Promise.race([sem.acquire().then(() => { free = true; sem.release(); }), tick(20)]);
  assert.equal(free, true, "the slot is free during the tools");
  await Promise.all([t1, t2]);
  assert.equal(a.released, 1);
  let other = false;
  const p = sem.acquire().then(() => { other = true; });
  await tick(20);
  assert.equal(other, false, "held again after both tools returned");
  a.close();
  await p;
});

test("the global lock is given back and taken again with the run's slot", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lease-"));
  const global = new GlobalSlots(dir, { "provider-a": 1 }, 5);
  const sem = new Semaphore(4);
  const a = lease(sem, 10, global);
  await a.take(false);
  assert.equal(readdirSync(join(dir, "provider-a")).length, 1);
  await a.during(async () => {
    await tick(40);
    assert.equal(readdirSync(join(dir, "provider-a")).length, 0, "the lock is released during the long tool");
  });
  assert.equal(readdirSync(join(dir, "provider-a")).length, 1, "taken again after it");
  a.close();
  assert.deepEqual(readdirSync(join(dir, "provider-a")), []);
});

test("0 disables the release", async () => {
  const sem = new Semaphore(1);
  const a = lease(sem, 0);
  await a.take(false);
  await a.during(async () => { await tick(30); });
  assert.equal(a.released, 0);
  a.close();
});

test("a cancelled agent stops waiting to take its slot back, and a slot that arrives later is handed back", async () => {
  const sem = new Semaphore(1);
  const ctl = new AbortController();
  const a = new SlotLease({
    acquireRun: (front) => sem.acquire(front),
    releaseRun: () => sem.release(),
    acquireGlobal: async () => undefined,
  }, 10, ctl.signal);
  await a.take(false);
  let finish!: () => void;
  const tool = a.during(() => new Promise<void>((r) => { finish = r; }));
  await tick(30);
  await sem.acquire();
  finish();
  await tick(10);
  ctl.abort();
  await tool;
  a.close();
  sem.release();
  await tick(10);
  let free = false;
  await Promise.race([sem.acquire().then(() => { free = true; }), tick(30)]);
  assert.equal(free, true, "no slot is left held by the cancelled agent");
});
