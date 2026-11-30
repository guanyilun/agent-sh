/** A model stream cut mid-response is re-sent: the run keeps its earlier steps and does not repeat tool calls. */
import test from "node:test";
import assert from "node:assert/strict";
import { runSubagent } from "../../src/agent/subagent.js";
import type { LlmClient } from "../../src/agent/llm-client.js";
import type { ToolDefinition } from "../../src/agent/types.js";

const usage = { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 };

// Request 1 asks for a tool; request 2 streams part of an answer and is cut; request 3 (the retry) answers.
function cutOnce(cut: Error, requests: unknown[][]) {
  let n = 0;
  return {
    model: "stub",
    stream: async (request: { messages: unknown[] }) => {
      requests.push(structuredClone(request.messages));
      const call = ++n;
      return (async function* () {
        if (call === 1) {
          yield { choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "touch", arguments: "{}" } }] } }] };
          yield { choices: [], usage };
        } else if (call === 2) {
          yield { choices: [{ delta: { content: "partial ans" } }] };
          throw cut;
        } else {
          yield { choices: [{ delta: { content: "done." } }] };
          yield { choices: [], usage };
        }
      })();
    },
  } as unknown as LlmClient;
}

for (const cut of [new TypeError("terminated"),
                   new Error("litellm.APIConnectionError: APIConnectionError: Hosted_vllmException - Connection closed.")]) {
  test(`a cut stream (${cut.message.slice(0, 24)}) is re-sent with the same conversation`, async () => {
    const requests: unknown[][] = [];
    let touched = 0;
    const touch: ToolDefinition = {
      name: "touch", description: "side effect", input_schema: { type: "object", properties: {} }, modifiesFiles: true,
      execute: async () => { touched++; return { content: "ok", exitCode: 0, isError: false }; },
    };
    const text = await runSubagent({ systemPrompt: "sys", task: "t", llmClient: cutOnce(cut, requests), tools: [touch] });
    assert.equal(text, "done.");
    assert.equal(touched, 1, "the tool step is not repeated");
    assert.equal(requests.length, 3);
    assert.deepEqual(requests[2], requests[1], "the retry re-sends the same conversation");
    assert.ok(JSON.stringify(requests[2]).includes("c1"), "which still holds the earlier tool step");
    assert.ok(!JSON.stringify(requests[2]).includes("partial ans"), "and nothing from the cut stream");
  });
}

test("a non-transient error is still fatal and not retried", async () => {
  let n = 0;
  const llmClient = { model: "stub", stream: async () => { n++; throw new Error("invalid request: bad tool schema"); } } as unknown as LlmClient;
  await assert.rejects(runSubagent({ systemPrompt: "s", task: "t", llmClient, tools: [] }), /bad tool schema/);
  assert.equal(n, 1);
});

// A gateway that stalls can end the stream cleanly with nothing in it; that is no answer.
function emptyThen(empties: number, requests: unknown[][]) {
  let n = 0;
  return {
    model: "stub",
    stream: async (request: { messages: unknown[] }) => {
      requests.push(structuredClone(request.messages));
      const call = ++n;
      return (async function* () {
        if (call === 1) {
          yield { choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "touch", arguments: "{}" } }] } }] };
        } else if (call <= 1 + empties) {
          yield { choices: [{ delta: { reasoning_content: "thinking" } }] };
        } else {
          yield { choices: [{ delta: { content: "done." } }] };
        }
        yield { choices: [], usage };
      })();
    },
  } as unknown as LlmClient;
}

test("an empty reply is re-sent with the same conversation, at most twice", async () => {
  for (const [empties, answer] of [[1, "done."], [2, "done."], [3, ""]] as const) {
    const requests: unknown[][] = [];
    let touched = 0;
    const touch: ToolDefinition = {
      name: "touch", description: "side effect", input_schema: { type: "object", properties: {} }, modifiesFiles: true,
      execute: async () => { touched++; return { content: "ok", exitCode: 0, isError: false }; },
    };
    const text = await runSubagent({ systemPrompt: "sys", task: "t", llmClient: emptyThen(empties, requests), tools: [touch] });
    assert.equal(text, answer, `${empties} empty replies`);
    assert.equal(touched, 1, "the tool step is not repeated");
    assert.equal(requests.length, 1 + Math.min(empties, 2) + 1);
    assert.deepEqual(requests[requests.length - 1], requests[1], "re-sends the same conversation");
  }
});

// The reasoning used the whole max_tokens: the step is re-sent within the turn (its earlier steps kept), two reasoning
// levels lower each time and with a note to act now; only when that also fails does the run fail with the reason.
function lengthThen(answerOn: number, requests: { effort: unknown; messages: unknown[] }[]) {
  let n = 0;
  return {
    model: "stub",
    stream: async (request: { messages: unknown[]; reasoning_effort?: unknown }) => {
      requests.push({ effort: request.reasoning_effort, messages: structuredClone(request.messages) });
      const call = ++n;
      return (async function* () {
        if (call === 1) {
          yield { choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "touch", arguments: "{}" } }] } }] };
          yield { choices: [], usage };
        } else if (call < answerOn) {
          yield { choices: [{ delta: { reasoning_content: "thinking" } }] };
          yield { choices: [{ delta: {}, finish_reason: "length" }] };
          yield { choices: [], usage };
        } else {
          yield { choices: [{ delta: { content: "done." } }] };
          yield { choices: [], usage };
        }
      })();
    },
  } as unknown as LlmClient;
}

test("a reply that reached max_tokens while reasoning is retried within the turn with less reasoning", async () => {
  const requests: { effort: unknown; messages: unknown[] }[] = [];
  let touched = 0;
  const touch: ToolDefinition = {
    name: "touch", description: "side effect", input_schema: { type: "object", properties: {} }, modifiesFiles: true,
    execute: async () => { touched++; return { content: "ok", exitCode: 0, isError: false }; },
  };
  const text = await runSubagent({ systemPrompt: "s", task: "t", llmClient: lengthThen(4, requests), tools: [touch],
                                   reasoningParams: { reasoning_effort: "xhigh" } });
  assert.equal(text, "done.");
  assert.equal(touched, 1, "the earlier tool step is kept, not repeated");
  assert.deepEqual(requests.map((r) => r.effort), ["xhigh", "xhigh", "medium", "minimal"]);
  assert.ok(JSON.stringify(requests[3].messages).includes("c1"), "the retry still holds the earlier tool step");
  assert.ok(JSON.stringify(requests[3].messages).includes("reasoned until the output limit"), "with the note to act now");
  assert.ok(!JSON.stringify(requests[1].messages).includes("reasoned until the output limit"), "the first try has no note");
});

test("a reply that keeps reaching max_tokens fails with the reason after the retries", async () => {
  const requests: { effort: unknown; messages: unknown[] }[] = [];
  const touch: ToolDefinition = {
    name: "touch", description: "x", input_schema: { type: "object", properties: {} },
    execute: async () => ({ content: "ok", exitCode: 0, isError: false }),
  };
  await assert.rejects(runSubagent({ systemPrompt: "s", task: "t", llmClient: lengthThen(99, requests), tools: [touch] }),
                       /max_tokens/);
  assert.equal(requests.length, 1 + 1 + 2);
});

test("every response reports its usage, finish reason and timing", async () => {
  const seen: Record<string, unknown>[] = [];
  const llmClient = {
    model: "stub",
    stream: async () => (async function* () {
      yield { choices: [{ delta: { content: "ok" } }] };
      yield { choices: [{ delta: {}, finish_reason: "stop" }] };
      yield { choices: [], usage: { prompt_tokens: 7, completion_tokens: 1, total_tokens: 8 } };
    })(),
  } as unknown as LlmClient;
  await runSubagent({ systemPrompt: "s", task: "t", llmClient, tools: [], onUsage: (u) => seen.push({ ...u }) });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].finish_reason, "stop");
  assert.equal(seen[0].prompt_tokens, 7);
  assert.equal(typeof seen[0].duration_ms, "number");
});
