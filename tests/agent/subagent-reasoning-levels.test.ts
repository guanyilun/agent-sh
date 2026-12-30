/** runSubagent: a retry after a reply cut at max_tokens lowers the effort only through the model's declared levels. */
import test from "node:test";
import assert from "node:assert/strict";
import { runSubagent } from "../../src/agent/subagent.js";
import type { LlmClient } from "../../src/agent/llm-client.js";

type StreamOpts = Record<string, unknown>;
const USAGE = { prompt_tokens: 5, completion_tokens: 7, total_tokens: 12 };

function cutTwiceClient(calls: StreamOpts[]) {
  return {
    model: "stub",
    stream: async (opts: StreamOpts) => {
      calls.push(opts);
      const cut = calls.length <= 2;
      return (async function* () {
        if (cut) {
          yield { choices: [{ delta: { reasoning_content: "thinking" } }] };
          yield { choices: [{ delta: {}, finish_reason: "length" }], usage: USAGE };
        } else {
          yield { choices: [{ delta: { content: "done." } }] };
          yield { choices: [{ delta: {}, finish_reason: "stop" }], usage: USAGE };
        }
      })();
    },
  } as unknown as LlmClient;
}

test("declared levels keep both length retries at an accepted effort", async () => {
  const calls: StreamOpts[] = [];
  await runSubagent({
    systemPrompt: "sys", task: "t", tools: [], llmClient: cutTwiceClient(calls),
    reasoningParams: { reasoning_effort: "high" }, reasoningLevels: ["low", "high", "xhigh", "max"],
  });
  assert.deepEqual(calls.map((c) => c.reasoning_effort), ["high", "low", "low"]);
});

test("without declared levels the retries walk the generic ladder", async () => {
  const calls: StreamOpts[] = [];
  await runSubagent({
    systemPrompt: "sys", task: "t", tools: [], llmClient: cutTwiceClient(calls),
    reasoningParams: { reasoning_effort: "high" },
  });
  assert.deepEqual(calls.map((c) => c.reasoning_effort), ["high", "low", "minimal"]);
});
