import { test } from "node:test";
import assert from "node:assert/strict";
import { Semaphore } from "../../examples/extensions/subagents/semaphore.ts";

test("a priority caller waits ahead of the callers already queued", async () => {
  const sem = new Semaphore(1);
  await sem.acquire();
  const order: string[] = [];
  const a = sem.acquire().then(() => order.push("first-queued"));
  const b = sem.acquire().then(() => order.push("second-queued"));
  const c = sem.acquire(true).then(() => order.push("priority"));
  sem.release(); await c;
  sem.release(); await a;
  sem.release(); await b;
  assert.deepEqual(order, ["priority", "first-queued", "second-queued"]);
});
