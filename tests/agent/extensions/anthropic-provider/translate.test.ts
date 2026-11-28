import { test } from "node:test";
import assert from "node:assert/strict";
import {
  AnthropicStreamTranslator,
  CONTENT_DETAIL_TYPE,
  supportsAdaptive,
  toMessagesRequest,
  type ChatChunk,
} from "../../../../src/agent/extensions/anthropic-provider/translate.js";

const tool = { type: "function", function: { name: "bash", description: "run", parameters: { type: "object", properties: { cmd: { type: "string" } } } } };

test("system hoisted, tools mapped, prefix and rolling cache breakpoints", () => {
  const body = toMessagesRequest({
    model: "claude-sonnet-5-5",
    messages: [
      { role: "system", content: "sys" },
      { role: "user", content: "first" },
      { role: "assistant", content: "ok" },
      { role: "user", content: "second" },
    ],
    tools: [tool],
    max_tokens: 1000,
  }) as any;
  assert.deepEqual(body.system, [{ type: "text", text: "sys", cache_control: { type: "ephemeral" } }]);
  assert.equal(body.tools[0].name, "bash");
  assert.equal(body.tools[0].input_schema.type, "object");
  assert.equal(body.tools[0].cache_control, undefined);
  assert.deepEqual(body.messages.map((m: any) => m.role), ["user", "assistant", "user"]);
  assert.deepEqual(body.messages[2].content[0].cache_control, { type: "ephemeral" });
  assert.deepEqual(body.messages[0].content[0].cache_control, { type: "ephemeral" });
  assert.equal(body.messages[1].content[0].cache_control, undefined);
  assert.equal(body.max_tokens, 1000);
  assert.equal(body.thinking.type, "adaptive");
  assert.equal(body.thinking.block_binding.prefix_mismatch_behavior, "drop_block");
  assert.equal(body.stream, true);
});

test("1h TTL and tool breakpoint when no system prompt", () => {
  const body = toMessagesRequest({ model: "claude-opus-5-5", messages: [{ role: "user", content: "x" }], tools: [tool] }, { cacheTtl: "1h" }) as any;
  assert.deepEqual(body.tools[0].cache_control, { type: "ephemeral", ttl: "1h" });
});

test("tool results merge into one user message ahead of notes; images convert", () => {
  const body = toMessagesRequest({
    model: "claude-opus-5-5",
    messages: [
      { role: "user", content: [{ type: "text", text: "look" }, { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }] },
      { role: "assistant", content: "", tool_calls: [
        { id: "t1", type: "function", function: { name: "bash", arguments: '{"cmd":"ls"}' } },
        { id: "t2", type: "function", function: { name: "bash", arguments: "not json" } },
      ] },
      { role: "tool", tool_call_id: "t1", content: "a.txt" },
      { role: "tool", tool_call_id: "t2", content: "" },
      { role: "user", content: "[note]" },
    ],
  }) as any;
  assert.deepEqual(body.messages[0].content[1].source, { type: "base64", media_type: "image/png", data: "AAAA" });
  assert.deepEqual(body.messages[1].content, [
    { type: "tool_use", id: "t1", name: "bash", input: { cmd: "ls" } },
    { type: "tool_use", id: "t2", name: "bash", input: {} },
  ]);
  const user = body.messages[2].content;
  assert.deepEqual(user.map((b: any) => b.type), ["tool_result", "tool_result", "text"]);
  assert.equal(user[0].content, "a.txt");
  assert.equal("content" in user[1], false);
  assert.equal(body.messages.length, 3);
});

test("stored content blocks replay verbatim, in original order", () => {
  const stored = [
    { type: "thinking", thinking: "plan", signature: "sig1" },
    { type: "text", text: "Checking." },
    { type: "thinking", thinking: "", signature: "sig2" },
    { type: "tool_use", id: "t1", name: "bash", input: { cmd: "ls" } },
  ];
  const assistant = {
    role: "assistant",
    content: "Checking.",
    tool_calls: [{ id: "t1", type: "function", function: { name: "bash", arguments: '{"cmd": "ls"}' } }],
    reasoning_details: [{ index: 0, type: CONTENT_DETAIL_TYPE, content: stored }],
  };
  const body = toMessagesRequest({ model: "claude-opus-5-5", messages: [{ role: "user", content: "go" }, assistant, { role: "tool", tool_call_id: "t1", content: "x" }] }) as any;
  assert.deepEqual(body.messages[1].content, stored);

  // An edited turn falls back to a rebuild (the API then drops the stale thinking).
  const edited = { ...assistant, content: "Changed." };
  const rebuilt = toMessagesRequest({ model: "claude-opus-5-5", messages: [{ role: "user", content: "go" }, edited] }) as any;
  assert.deepEqual(rebuilt.messages[1].content.map((b: any) => b.type), ["text", "tool_use"]);
});

test("effort maps to output_config; fast-path default; older models skip adaptive", () => {
  const withEffort = toMessagesRequest({ model: "claude-opus-5-5", messages: [{ role: "user", content: "x" }], reasoning_effort: "xhigh" }) as any;
  assert.deepEqual(withEffort.output_config, { effort: "xhigh" });
  const fast = toMessagesRequest({ model: "claude-haiku-5-5", messages: [{ role: "user", content: "x" }] }, { defaultEffort: "low" }) as any;
  assert.deepEqual(fast.output_config, { effort: "low" });
  const none = toMessagesRequest({ model: "claude-haiku-5-5", messages: [{ role: "user", content: "x" }] }) as any;
  assert.equal(none.output_config, undefined);
  assert.equal(supportsAdaptive("claude-opus-4-6"), true);
  assert.equal(supportsAdaptive("claude-sonnet-4-5-20250929"), false);
  assert.equal(supportsAdaptive("claude-haiku-4-5"), false);
  assert.equal(supportsAdaptive("claude-fable-5-2"), true);
  const old = toMessagesRequest({ model: "claude-haiku-4-5", messages: [{ role: "user", content: "x" }] }) as any;
  assert.equal(old.thinking, undefined);
});

test("leading assistant gets a user turn in front", () => {
  const body = toMessagesRequest({ model: "claude-opus-5-5", messages: [{ role: "assistant", content: "hi" }, { role: "user", content: "x" }] }) as any;
  assert.equal(body.messages[0].role, "user");
});

function run(events: any[]): ChatChunk[] {
  const t = new AnthropicStreamTranslator("claude-opus-5-5");
  return [...events.flatMap((e) => t.push(e)), ...t.end()];
}

test("stream: thinking, text, tool call, cache-aware usage, replayable content", () => {
  const chunks = run([
    { type: "message_start", message: { id: "msg_1", model: "claude-opus-5-5", usage: { input_tokens: 10, cache_read_input_tokens: 900, cache_creation_input_tokens: 90, output_tokens: 1 } } },
    { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "hmm" } },
    { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "SIG" } },
    { type: "content_block_stop", index: 0 },
    { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "Hi" } },
    { type: "content_block_stop", index: 1 },
    { type: "content_block_start", index: 2, content_block: { type: "tool_use", id: "toolu_1", name: "bash", input: {} } },
    { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: '{"cmd":' } },
    { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: '"ls"}' } },
    { type: "content_block_stop", index: 2 },
    { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 42 } },
    { type: "message_stop" },
  ]);
  const deltas = chunks.flatMap((c) => c.choices.map((ch) => ch.delta));
  assert.equal(deltas.map((d) => d.reasoning ?? "").join(""), "hmm");
  assert.equal(deltas.map((d) => d.content ?? "").join(""), "Hi");
  const args = deltas.flatMap((d: any) => d.tool_calls ?? []).map((t: any) => t.function.arguments).join("");
  assert.equal(args, '{"cmd":"ls"}');
  const detail = deltas.find((d: any) => d.reasoning_details) as any;
  assert.deepEqual(detail.reasoning_details[0].content, [
    { type: "thinking", thinking: "hmm", signature: "SIG" },
    { type: "text", text: "Hi" },
    { type: "tool_use", id: "toolu_1", name: "bash", input: { cmd: "ls" } },
  ]);
  assert.equal(chunks.find((c) => c.choices[0]?.finish_reason)?.choices[0]?.finish_reason, "tool_calls");
  assert.deepEqual(chunks.at(-1)!.usage, { prompt_tokens: 1000, completion_tokens: 42, total_tokens: 1042, prompt_tokens_details: { cached_tokens: 900 } });
});

test("stream: refusal surfaces a note and content_filter", () => {
  const chunks = run([
    { type: "message_start", message: { id: "m", model: "claude-opus-5-5", usage: { input_tokens: 5, output_tokens: 0 } } },
    { type: "message_delta", delta: { stop_reason: "refusal", stop_details: { type: "refusal", category: "cyber", explanation: null } }, usage: { output_tokens: 0 } },
  ]);
  const text = chunks.flatMap((c) => c.choices.map((ch) => ch.delta.content ?? "")).join("");
  assert.match(text, /declined this request \(cyber\)/);
  assert.equal(chunks.find((c) => c.choices[0]?.finish_reason)?.choices[0]?.finish_reason, "content_filter");
});
