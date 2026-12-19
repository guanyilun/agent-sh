import test from "node:test";
import assert from "node:assert/strict";
import type { Job } from "agent-sh/utils/jobs.js";
import { formatJobOutput, formatJobRow } from "../src/jobs-picker.js";

const plain = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

function job(patch: Partial<Job>): Job {
  const now = Date.now();
  return {
    id: 2, label: "$ make test", status: "running", startedAt: now - 64_000,
    lastProgress: "", result: "", read: false, announced: false, controller: new AbortController(),
    ...patch,
  };
}

test("a running row shows elapsed time and the last progress line", () => {
  assert.equal(plain(formatJobRow(job({ lastProgress: "compiling foo.c" }))), "⧗ #2 $ make test  running 1m04s · compiling foo.c");
});

test("a finished row shows how it ended and whether the agent has read it", () => {
  const ended = job({ status: "failed", endedAt: Date.now() - 52_000 });
  assert.equal(plain(formatJobRow(ended)), "✗ #2 $ make test  failed after 12s · unread");
  assert.equal(plain(formatJobRow({ ...ended, status: "done", read: true })), "✓ #2 $ make test  done after 12s");
});

test("output shows the result once finished and the output so far while running", () => {
  const done = job({ status: "done", endedAt: Date.now(), result: "exit code 0\n\nall good\n" });
  assert.deepEqual(formatJobOutput(done, "ignored").map(plain).slice(1), ["  exit code 0", "  ", "  all good"]);
  assert.deepEqual(formatJobOutput(job({}), "step 1\nstep 2").map(plain).slice(1), ["  step 1", "  step 2"]);
  assert.deepEqual(formatJobOutput(job({}), "").map(plain).slice(1), ["  (no output yet)"]);
});

test("long output keeps the last lines and says how many were dropped", () => {
  const sofar = Array.from({ length: 50 }, (_, i) => `line ${i + 1}`).join("\n");
  const out = formatJobOutput(job({}), sofar).map(plain);
  assert.equal(out[1], "  … 20 earlier lines");
  assert.equal(out.at(-1), "  line 50");
  assert.equal(out.length, 32);
});
