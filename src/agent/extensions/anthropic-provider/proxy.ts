/** Loopback Chat Completions endpoint that forwards to the native Messages API. */
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import Anthropic from "@anthropic-ai/sdk";
import { aggregate, AnthropicStreamTranslator, toMessagesRequest, type CacheTtl, type ChatChunk, type ChatRequest } from "./translate.js";

/** Envelope type ash's retry logic reads `retryable` from. */
export const PROXY_ERROR_TYPE = "anthropic_proxy_error";

export interface ProxyOptions {
  secret: string;
  /** Read per request so a key added with `agent-sh auth` applies without restart. */
  getApiKey: () => string | undefined;
  baseURL?: string;
  cacheTtl?: CacheTtl;
  /** Effort for non-streaming fast paths (suggestions) that send none. */
  fastPathEffort?: string;
  timeoutMs?: number;
}

export interface Proxy {
  baseURL: string;
  close: () => Promise<void>;
}

export async function startProxy(opts: ProxyOptions): Promise<Proxy> {
  let client: { key: string; sdk: Anthropic } | undefined;
  const sdkFor = (key: string): Anthropic => {
    if (client?.key !== key) {
      // ash owns retries; the SDK's own would double them.
      client = { key, sdk: new Anthropic({ apiKey: key, baseURL: opts.baseURL, maxRetries: 0, timeout: opts.timeoutMs ?? 30 * 60_000 }) };
    }
    return client.sdk;
  };
  const server = http.createServer((req, res) => {
    handle(req, res, opts, sdkFor).catch((err) => sendError(res, 502, errorText(err)));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  server.unref();
  const { port } = server.address() as AddressInfo;
  return {
    baseURL: `http://127.0.0.1:${port}/v1`,
    close: () => new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    }),
  };
}

async function handle(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  opts: ProxyOptions,
  sdkFor: (key: string) => Anthropic,
): Promise<void> {
  if (req.headers.authorization !== `Bearer ${opts.secret}`) return sendError(res, 401, "Invalid proxy key");
  const { pathname } = new URL(req.url ?? "/", "http://localhost");
  if (req.method !== "POST" || pathname !== "/v1/chat/completions") {
    return sendError(res, 404, `Not found: ${req.method} ${pathname}`);
  }
  const key = opts.getApiKey();
  if (!key) return sendError(res, 401, "No Anthropic API key. Run `agent-sh auth` or set ANTHROPIC_API_KEY.");

  const chat = JSON.parse(await readBody(req)) as ChatRequest;
  const body = toMessagesRequest(chat, {
    cacheTtl: opts.cacheTtl,
    ...(chat.stream ? {} : { defaultEffort: opts.fastPathEffort }),
  });

  const abort = new AbortController();
  const onClose = () => { if (!res.writableFinished) abort.abort(); };
  res.on("close", onClose);
  let outputStarted = false;
  try {
    const stream = await sdkFor(key).beta.messages.create(body, { signal: abort.signal });
    const translator = new AnthropicStreamTranslator(chat.model);

    if (!chat.stream) {
      const chunks: ChatChunk[] = [];
      for await (const event of stream) chunks.push(...translator.push(event));
      chunks.push(...translator.end());
      return sendJson(res, 200, aggregate(chunks));
    }

    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
    const write = (chunk: ChatChunk) => {
      outputStarted = true;
      res.write(`data: ${JSON.stringify(chunk)}\n\n`);
    };
    for await (const event of stream) for (const c of translator.push(event)) write(c);
    for (const c of translator.end()) write(c);
    res.end("data: [DONE]\n\n");
  } catch (err) {
    if (res.destroyed || abort.signal.aborted) return;
    const { status, message, retryAfter } = describe(err);
    // Replaying after output reached ash would duplicate it in the UI.
    const retryable = !outputStarted && (status === undefined
      ? err instanceof Anthropic.APIConnectionError
      : [408, 409, 429, 529].includes(status) || status >= 500);
    sendError(res, status ?? 502, message, retryAfter, { retryable, partial: outputStarted });
  } finally {
    res.removeListener("close", onClose);
  }
}

function describe(err: unknown): { status?: number; message: string; retryAfter?: string } {
  if (err instanceof Anthropic.APIError) {
    const body = err.error as { error?: { type?: string; message?: string } } | undefined;
    const type = body?.error?.type;
    // Mid-stream error events arrive without an HTTP status.
    const status = err.status ?? (type === "overloaded_error" ? 529 : type === "rate_limit_error" ? 429 : type === "api_error" ? 500 : undefined);
    const detail = body?.error?.message ?? err.message;
    return {
      status,
      message: `Anthropic API error${status ? ` ${status}` : ""}${type ? ` (${type})` : ""}: ${detail}`,
      retryAfter: err.headers?.get?.("retry-after") ?? undefined,
    };
  }
  return { message: errorText(err) };
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf-8")));
    req.on("error", reject);
  });
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(payload));
}

function sendError(res: http.ServerResponse, status: number, message: string, retryAfter?: string,
  details: { retryable?: boolean; partial?: boolean } = {}): void {
  const retryable = details.retryable ?? ([408, 409, 429, 529].includes(status) || status >= 500);
  const error = { message, type: PROXY_ERROR_TYPE, status, ...details, retryable, ...(retryAfter ? { retry_after: retryAfter } : {}) };
  if (res.headersSent) {
    res.end(`data: ${JSON.stringify({ error })}\n\n`);
    return;
  }
  if (!retryable) res.setHeader("x-should-retry", "false");
  if (retryAfter) res.setHeader("retry-after", retryAfter);
  sendJson(res, status, { error });
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
