import test from "node:test";
import assert from "node:assert/strict";
import { lowerReasoning } from "../../src/agent/agent-loop.js";

test("undeclared levels: steps down the generic ladder", () => {
  assert.deepEqual(lowerReasoning({ reasoning_effort: "high" }, 0), { reasoning_effort: "high" });
  assert.deepEqual(lowerReasoning({ reasoning_effort: "high" }, 1), { reasoning_effort: "medium" });
  assert.deepEqual(lowerReasoning({ reasoning_effort: "max" }, 2), { reasoning_effort: "high" });
});

test("declared levels: descent stays inside them", () => {
  const levels = ["low", "high", "xhigh", "max"];
  assert.deepEqual(lowerReasoning({ reasoning_effort: "high" }, 1, levels), { reasoning_effort: "low" });
  assert.deepEqual(lowerReasoning({ reasoning_effort: "xhigh" }, 2, levels), { reasoning_effort: "low" });
  assert.deepEqual(lowerReasoning({ reasoning_effort: "low" }, 3, levels), { reasoning_effort: "low" });
});

test("declared levels: off is not a descent target", () => {
  const levels = ["off", "low", "high", "max"];
  assert.deepEqual(lowerReasoning({ reasoning_effort: "low" }, 2, levels), { reasoning_effort: "low" });
});

test("effort outside the ladder is left alone", () => {
  assert.deepEqual(lowerReasoning({ reasoning_effort: "42" }, 1, ["low", "high"]), { reasoning_effort: "42" });
  assert.deepEqual(lowerReasoning({}, 1, ["low", "high"]), {});
  assert.deepEqual(lowerReasoning({ reasoning_effort: "high" }, -1), { reasoning_effort: "high" });
});
