/** RunStore.journal(): the resume replay, read line by line. */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RunStore } from "../../examples/extensions/subagents/runs.js";

test("journal() reads line by line: entries across read chunks, a cut last line skipped, a bad middle line an error", () => {
  const root = join(tmpdir(), `journal-${process.pid}-${Date.now()}`);
  mkdirSync(join(root, "r1"), { recursive: true });
  const big = "x".repeat(5 << 20);
  const lines = [{ seq: 1, key: "a", output: big, tokens: 1 }, { seq: 2, key: "b", output: "é字", tokens: 2 }]
    .map(e => JSON.stringify(e));
  writeFileSync(join(root, "r1", "journal.jsonl"), lines.join("\n") + "\n" + '{"seq": 3, "key": "c", "outp');
  const s = new RunStore(root);
  const entries = s.journal("r1");
  assert.equal(entries.length, 2);
  assert.equal((entries[0]!.output as string).length, big.length);
  assert.equal(entries[1]!.output, "é字");
  assert.deepEqual(s.journal("missing"), []);
  mkdirSync(join(root, "r2"));
  writeFileSync(join(root, "r2", "journal.jsonl"), lines[1] + "\nnot json\n" + lines[1] + "\n");
  assert.throws(() => s.journal("r2"), /journal of run r2, line 2/);
});
