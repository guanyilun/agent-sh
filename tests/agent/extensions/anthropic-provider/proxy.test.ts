import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import OpenAI from "openai";
import { startProxy, type Proxy } from "../../../../src/agent/extensions/anthropic-provider/proxy.js";

const EVENTS = [
  { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: "claude-opus-5-5", content: [], stop_reason: null, usage: { input_tokens: 3, cache_read_input_tokens: 100, cache_creation_input_tokens: 0, output_tokens: 1 } } },
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hello" } },
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 7 } },
  { type: "message_stop" },
];

type Seen = { headers: http.IncomingHttpHeaders; body: any };
const seen: Seen[] = [];
let mode: "ok" | "overloaded" | "bad" | "cut-tool" = "ok";
let upstream: http.Server;
let proxy: Proxy;
let key: string | undefined = "sk-test";
const secret = "s3cret";

before(async () => {
  upstream = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      seen.push({ headers: req.headers, body: JSON.parse(raw) });
      if (mode === "bad") {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "nope" } }));
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (mode === "overloaded") {
        res.write(`event: error\ndata: ${JSON.stringify({ type: "error", error: { type: "overloaded_error", message: "Overloaded" } })}\n\n`);
        res.end();
        return;
      }
      const events = mode === "cut-tool" ? [
        EVENTS[0],
        { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "t1", name: "probe", input: {} } },
        { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{}" } },
        { type: "content_block_stop", index: 0 }, // EOF before message_delta.stop_reason
      ] : EVENTS;
      for (const e of events) res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
      res.end();
    });
  });
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", () => r()));
  const { port } = upstream.address() as AddressInfo;
  proxy = await startProxy({ secret, getApiKey: () => key, baseURL: `http://127.0.0.1:${port}`, fastPathEffort: "low" });
});

after(async () => {
  await proxy.close();
  upstream.close();
});

const client = () => new OpenAI({ apiKey: secret, baseURL: proxy.baseURL, maxRetries: 0 });

test("streams native Messages events back as chat chunks with cache usage", async () => {
  mode = "ok";
  seen.length = 0;
  const stream = await client().chat.completions.create({
    model: "claude-opus-5-5",
    messages: [{ role: "system", content: "sys" }, { role: "user", content: "hi" }],
    stream: true,
    stream_options: { include_usage: true },
    reasoning_effort: "high",
  } as any);
  let text = "";
  let usage: any;
  let finish: string | null = null;
  for await (const c of stream as any) {
    text += c.choices[0]?.delta?.content ?? "";
    finish = c.choices[0]?.finish_reason ?? finish;
    if (c.usage) usage = c.usage;
  }
  assert.equal(text, "Hello");
  assert.equal(finish, "stop");
  assert.equal(usage.prompt_tokens, 103);
  assert.equal(usage.prompt_tokens_details.cached_tokens, 100);
  const req = seen[0]!;
  assert.ok(req.headers["x-api-key"] === "sk-test" || req.headers.authorization === "Bearer sk-test");
  assert.match(String(req.headers["anthropic-beta"]), /thinking-binding-controls-2026-08-01/);
  assert.deepEqual(req.body.output_config, { effort: "high" });
  assert.equal(req.body.system[0].text, "sys");
});

test("non-streaming requests aggregate and get the fast-path effort", async () => {
  mode = "ok";
  seen.length = 0;
  const res = await client().chat.completions.create({ model: "claude-haiku-5-5", messages: [{ role: "user", content: "hi" }], max_tokens: 50 });
  assert.equal(res.choices[0]!.message.content, "Hello");
  assert.deepEqual(seen[0]!.body.output_config, { effort: "low" });
  assert.equal(seen[0]!.body.max_tokens, 50);
});

test("upstream 400 is passed through as non-retryable", async () => {
  mode = "bad";
  await assert.rejects(
    client().chat.completions.create({ model: "claude-opus-5-5", messages: [{ role: "user", content: "hi" }] }),
    (err: any) => err.status === 400 && err.error?.retryable === false && /nope/.test(err.message),
  );
});

test("mid-stream overloaded error is retryable before output", async () => {
  mode = "overloaded";
  const stream = await client().chat.completions.create({ model: "claude-opus-5-5", messages: [{ role: "user", content: "hi" }], stream: true });
  await assert.rejects(async () => { for await (const _ of stream) { /* drain */ } },
    (err: any) => err.error?.retryable === true && err.error?.status === 529);
});

test("EOF after a tool block is a partial stream error, not a tool_calls finish", async () => {
  mode = "cut-tool";
  const stream = await client().chat.completions.create({ model: "m", messages: [{ role: "user", content: "hi" }], stream: true });
  await assert.rejects(async () => {
    for await (const chunk of stream) assert.ok(!chunk.choices[0]?.finish_reason);
  }, (err: any) => err.error?.status === 502 && err.error.partial === true && err.error.retryable === false);
});

test("EOF after a tool block cannot produce an aggregated tool call", async () => {
  mode = "cut-tool";
  await assert.rejects(client().chat.completions.create({ model: "m", messages: [{ role: "user", content: "hi" }] }),
    (err: any) => err.status === 502 && err.error?.retryable === false && /stop_reason/.test(err.message));
});

test("missing key and wrong secret are rejected", async () => {
  await assert.rejects(new OpenAI({ apiKey: "wrong", baseURL: proxy.baseURL, maxRetries: 0 }).chat.completions.create({ model: "m", messages: [] }),
    (err: any) => err.status === 401);
  key = undefined;
  await assert.rejects(client().chat.completions.create({ model: "m", messages: [{ role: "user", content: "x" }] }),
    (err: any) => err.status === 401 && /No Anthropic API key/.test(err.message));
  key = "sk-test";
});
