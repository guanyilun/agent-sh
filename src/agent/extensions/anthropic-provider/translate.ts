/** Chat Completions (what ash speaks) ⇄ Anthropic Messages API. */
import type Anthropic from "@anthropic-ai/sdk";

type BlockParam = Anthropic.Beta.BetaContentBlockParam;
type MessageParam = Anthropic.Beta.BetaMessageParam;

export interface ChatToolCall {
  id: string;
  type?: string;
  function: { name: string; arguments?: string };
}

export interface ChatMessage {
  role: string;
  content?: unknown;
  tool_calls?: ChatToolCall[];
  tool_call_id?: string;
  reasoning_details?: unknown;
}

export interface ChatTool {
  type: string;
  function?: { name: string; description?: string; parameters?: unknown };
}

export interface ChatRequest {
  model: string;
  messages: ChatMessage[];
  tools?: ChatTool[];
  stream?: boolean;
  reasoning_effort?: string;
  max_tokens?: number;
  max_completion_tokens?: number;
  stop?: string | string[];
}

export interface ChatUsage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  prompt_tokens_details?: { cached_tokens: number };
}

export interface ChatChunk {
  id: string;
  object: "chat.completion.chunk";
  created: number;
  model: string;
  choices: Array<{ index: 0; delta: Record<string, unknown>; finish_reason: string | null }>;
  usage?: ChatUsage;
}

/** reasoning_details entry carrying an assistant turn's original content blocks. */
export const CONTENT_DETAIL_TYPE = "anthropic.content";

/** Betas every request sends: drop (not 400) thinking blocks whose prefix ash edited. */
export const BETAS = ["thinking-binding-controls-2026-08-01"];

export type CacheTtl = "5m" | "1h";

export interface TranslateOptions {
  cacheTtl?: CacheTtl;
  /** Effort for requests that carry none (non-streaming fast paths). */
  defaultEffort?: string;
}

const EFFORTS = new Set(["low", "medium", "high", "xhigh", "max"]);

/** Claude 4.6+ and 5.x take adaptive thinking; older models reject it. */
export function supportsAdaptive(model: string): boolean {
  const m = /claude-(?:opus|sonnet|haiku|fable|mythos)-(\d+)(?:-(\d{1,2}))?(?!\d)/.exec(model);
  if (!m) return /claude-(?:fable|mythos)/.test(model);
  const major = Number(m[1]);
  const minor = m[2] === undefined ? 0 : Number(m[2]);
  return major >= 5 || (major === 4 && minor >= 6);
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((p) => p?.type === "text" && typeof p.text === "string")
    .map((p) => p.text as string)
    .join("\n");
}

type InputBlock = Anthropic.Beta.BetaTextBlockParam | Anthropic.Beta.BetaImageBlockParam;

function imageBlock(url: string): Anthropic.Beta.BetaImageBlockParam {
  const m = /^data:([^;,]+);base64,(.*)$/s.exec(url);
  if (m) {
    return {
      type: "image",
      source: { type: "base64", media_type: m[1] as Anthropic.Beta.BetaBase64ImageSource["media_type"], data: m[2]! },
    };
  }
  return { type: "image", source: { type: "url", url } };
}

function inputBlocks(content: unknown): InputBlock[] {
  if (typeof content === "string") return content ? [{ type: "text", text: content }] : [];
  if (!Array.isArray(content)) return [];
  const out: InputBlock[] = [];
  for (const p of content) {
    if (p?.type === "text" && typeof p.text === "string" && p.text) {
      out.push({ type: "text", text: p.text });
    } else if (p?.type === "image_url") {
      const url = typeof p.image_url === "string" ? p.image_url : p.image_url?.url;
      if (typeof url === "string") out.push(imageBlock(url));
    }
  }
  return out;
}

function parseArgs(args: string | undefined): Record<string, unknown> {
  try {
    const v = JSON.parse(args || "{}");
    return v && typeof v === "object" && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
}

function storedContent(details: unknown): BlockParam[] | undefined {
  if (!Array.isArray(details)) return undefined;
  const d = details.find((x) => x?.type === CONTENT_DETAIL_TYPE && Array.isArray(x.content));
  return d?.content as BlockParam[] | undefined;
}

/** Original blocks when ash's view of the turn still matches them; signatures
 *  bind thinking to this exact order, so a rebuilt turn would fail the check. */
function assistantBlocks(m: ChatMessage): BlockParam[] {
  const calls = m.tool_calls ?? [];
  const stored = storedContent(m.reasoning_details);
  if (stored) {
    const ids = stored.filter((b) => b.type === "tool_use").map((b) => (b as Anthropic.Beta.BetaToolUseBlockParam).id);
    const text = stored.filter((b) => b.type === "text").map((b) => (b as Anthropic.Beta.BetaTextBlockParam).text).join("");
    if (ids.length === calls.length && ids.every((id, i) => id === calls[i]!.id) && text === textOf(m.content)) {
      return stored;
    }
  }
  const out: BlockParam[] = [];
  const text = textOf(m.content);
  if (text) out.push({ type: "text", text });
  for (const tc of calls) {
    out.push({ type: "tool_use", id: tc.id, name: tc.function.name, input: parseArgs(tc.function.arguments) });
  }
  return out;
}

function toolResult(m: ChatMessage): Anthropic.Beta.BetaToolResultBlockParam {
  const content = typeof m.content === "string" ? m.content : inputBlocks(m.content);
  const empty = typeof content === "string" ? !content : content.length === 0;
  return { type: "tool_result", tool_use_id: m.tool_call_id ?? "", ...(empty ? {} : { content }) };
}

const CACHEABLE = new Set(["text", "image", "tool_use", "tool_result", "document"]);

function markLastCacheable(blocks: BlockParam[], cacheControl: Anthropic.Beta.BetaCacheControlEphemeral): boolean {
  for (let i = blocks.length - 1; i >= 0; i--) {
    const b = blocks[i]!;
    if (CACHEABLE.has(b.type)) {
      blocks[i] = { ...b, cache_control: cacheControl } as BlockParam;
      return true;
    }
  }
  return false;
}

export function toMessagesRequest(
  req: ChatRequest,
  opts: TranslateOptions = {},
): Anthropic.Beta.MessageCreateParamsStreaming {
  const system: Anthropic.Beta.BetaTextBlockParam[] = [];
  const messages: MessageParam[] = [];
  let inPreamble = true;

  const push = (role: "user" | "assistant", blocks: BlockParam[]) => {
    if (!blocks.length) return;
    const last = messages[messages.length - 1];
    if (last?.role === role) (last.content as BlockParam[]).push(...blocks);
    else messages.push({ role, content: [...blocks] });
  };

  for (const m of req.messages ?? []) {
    if (m.role === "system" || m.role === "developer") {
      const text = textOf(m.content);
      if (!text) continue;
      if (inPreamble) system.push({ type: "text", text });
      else push("user", [{ type: "text", text }]);
      continue;
    }
    inPreamble = false;
    if (m.role === "user") push("user", inputBlocks(m.content));
    else if (m.role === "assistant") push("assistant", assistantBlocks(m));
    else if (m.role === "tool") push("user", [toolResult(m)]);
  }

  // tool_result blocks must lead their user message.
  for (const msg of messages) {
    if (msg.role !== "user") continue;
    const blocks = msg.content as BlockParam[];
    msg.content = [...blocks.filter((b) => b.type === "tool_result"), ...blocks.filter((b) => b.type !== "tool_result")];
  }
  if (messages[0]?.role === "assistant") messages.unshift({ role: "user", content: [{ type: "text", text: "(continued)" }] });

  const tools: Anthropic.Beta.BetaTool[] = (req.tools ?? [])
    .filter((t) => t.type === "function" && t.function?.name)
    .map((t) => ({
      name: t.function!.name,
      description: t.function!.description ?? "",
      input_schema: (t.function!.parameters ?? { type: "object", properties: {} }) as Anthropic.Beta.BetaTool.InputSchema,
    }));

  // Breakpoints: stable prefix (tools → system), the previous user turn, the newest block.
  const cacheControl: Anthropic.Beta.BetaCacheControlEphemeral = { type: "ephemeral", ...(opts.cacheTtl === "1h" ? { ttl: "1h" } : {}) };
  if (system.length) system[system.length - 1] = { ...system[system.length - 1]!, cache_control: cacheControl };
  else if (tools.length) tools[tools.length - 1] = { ...tools[tools.length - 1]!, cache_control: cacheControl };
  const last = messages[messages.length - 1];
  if (last) markLastCacheable(last.content as BlockParam[], cacheControl);
  for (let i = messages.length - 2; i >= 0; i--) {
    if (messages[i]!.role === "user") {
      markLastCacheable(messages[i]!.content as BlockParam[], cacheControl);
      break;
    }
  }

  const effort = req.reasoning_effort && EFFORTS.has(req.reasoning_effort) ? req.reasoning_effort : opts.defaultEffort;
  const stop = (Array.isArray(req.stop) ? req.stop : req.stop ? [req.stop] : []).filter((s) => s.trim());
  const adaptive = supportsAdaptive(req.model);

  return {
    model: req.model,
    max_tokens: req.max_tokens ?? req.max_completion_tokens ?? 16_000,
    messages,
    ...(system.length ? { system } : {}),
    ...(tools.length ? { tools } : {}),
    ...(adaptive ? {
      thinking: { type: "adaptive", display: "summarized", block_binding: { prefix_mismatch_behavior: "drop_block" } },
    } : {}),
    ...(effort ? { output_config: { effort: effort as Anthropic.Beta.BetaOutputConfig["effort"] } } : {}),
    ...(stop.length ? { stop_sequences: stop } : {}),
    betas: BETAS,
    stream: true,
  } as Anthropic.Beta.MessageCreateParamsStreaming;
}

type StreamEvent = Anthropic.Beta.BetaRawMessageStreamEvent;

interface BlockState {
  block: Record<string, any>;
  /** tool_calls index for tool_use blocks. */
  toolIndex?: number;
  json?: string;
}

const FINISH: Record<string, string> = {
  end_turn: "stop",
  stop_sequence: "stop",
  pause_turn: "stop",
  tool_use: "tool_calls",
  max_tokens: "length",
  model_context_window_exceeded: "length",
  refusal: "content_filter",
};

export class AnthropicStreamTranslator {
  private id = `chatcmpl-anthropic-${Date.now().toString(36)}`;
  private readonly created = Math.floor(Date.now() / 1000);
  private model: string;
  private sentRole = false;
  private readonly blocks = new Map<number, BlockState>();
  private readonly order: number[] = [];
  private toolCount = 0;
  private reasoningOpen = false;
  private stopReason: string | undefined;
  private refusal: { category?: string | null; explanation?: string | null } | undefined;
  private input = 0;
  private cacheRead = 0;
  private cacheWrite = 0;
  private output = 0;
  private sawUsage = false;

  constructor(model: string) {
    this.model = model;
  }

  push(event: StreamEvent): ChatChunk[] {
    switch (event.type) {
      case "message_start": {
        const msg = event.message;
        if (msg.id) this.id = msg.id;
        if (msg.model) this.model = msg.model;
        this.takeUsage(msg.usage as unknown as Record<string, unknown>);
        return [];
      }
      case "content_block_start": {
        const block = { ...(event.content_block as unknown as Record<string, any>) };
        const state: BlockState = { block };
        this.blocks.set(event.index, state);
        this.order.push(event.index);
        if (block.type === "thinking") {
          block.thinking ??= "";
          block.signature ??= "";
          return [];
        }
        if (block.type === "text") block.text ??= "";
        if (block.type === "tool_use") {
          state.toolIndex = this.toolCount++;
          state.json = "";
          return [this.chunk({
            tool_calls: [{ index: state.toolIndex, id: block.id, type: "function", function: { name: block.name, arguments: "" } }],
          })];
        }
        return [];
      }
      case "content_block_delta": {
        const state = this.blocks.get(event.index);
        if (!state) return [];
        const d = event.delta as unknown as Record<string, any>;
        switch (d.type) {
          case "text_delta":
            state.block.text = (state.block.text ?? "") + d.text;
            return d.text ? [this.chunk({ content: d.text })] : [];
          case "thinking_delta": {
            if (!d.thinking) return [];
            const lead = this.reasoningOpen && state.block.thinking === "" ? "\n\n" : "";
            state.block.thinking += d.thinking;
            this.reasoningOpen = true;
            return [this.chunk({ reasoning: lead + d.thinking })];
          }
          case "signature_delta":
            state.block.signature = (state.block.signature ?? "") + d.signature;
            return [];
          case "input_json_delta":
            if (!d.partial_json || state.toolIndex === undefined) return [];
            state.json += d.partial_json;
            return [this.chunk({ tool_calls: [{ index: state.toolIndex, function: { arguments: d.partial_json } }] })];
          default:
            return [];
        }
      }
      case "content_block_stop": {
        const state = this.blocks.get(event.index);
        if (state?.block.type === "tool_use") state.block.input = parseArgs(state.json);
        return [];
      }
      case "message_delta": {
        const delta = event.delta as unknown as Record<string, any>;
        if (delta.stop_reason) this.stopReason = delta.stop_reason;
        if (delta.stop_details?.type === "refusal") this.refusal = delta.stop_details;
        this.takeUsage(event.usage as unknown as Record<string, unknown>);
        return [];
      }
      default:
        return [];
    }
  }

  /** Refusal note, the replayable content, finish_reason, then usage. */
  end(): ChatChunk[] {
    const out: ChatChunk[] = [];
    if (this.stopReason === "refusal") {
      const why = [this.refusal?.category, this.refusal?.explanation].filter(Boolean).join(": ");
      out.push(this.chunk({ content: `\n\n[Claude declined this request${why ? ` (${why})` : ""}.]` }));
    }
    const content = this.order.map((i) => this.blocks.get(i)!.block)
      .filter((b) => ["text", "thinking", "redacted_thinking", "tool_use"].includes(b.type))
      .map(({ citations: _c, ...b }) => b);
    if (content.some((b) => b.type === "thinking" || b.type === "redacted_thinking")) {
      out.push(this.chunk({ reasoning_details: [{ index: 0, type: CONTENT_DETAIL_TYPE, content }] }));
    }
    // A complete tool block alone doesn't mean the message finished. The
    // stream can end before message_delta supplies the actual stop reason.
    const finish = this.stopReason && FINISH[this.stopReason];
    if (this.toolCount && !finish) throw new Error("Anthropic tool call ended without a recognized stop_reason.");
    out.push(this.chunk({}, finish ?? "stop"));
    if (this.sawUsage) {
      const prompt = this.input + this.cacheRead + this.cacheWrite;
      out.push({
        ...this.base(),
        choices: [],
        usage: {
          prompt_tokens: prompt,
          completion_tokens: this.output,
          total_tokens: prompt + this.output,
          prompt_tokens_details: { cached_tokens: this.cacheRead },
        },
      });
    }
    return out;
  }

  private takeUsage(u: Record<string, unknown> | null | undefined): void {
    if (!u) return;
    const num = (k: string) => (typeof u[k] === "number" ? (u[k] as number) : undefined);
    this.input = num("input_tokens") ?? this.input;
    this.cacheRead = num("cache_read_input_tokens") ?? this.cacheRead;
    this.cacheWrite = num("cache_creation_input_tokens") ?? this.cacheWrite;
    this.output = num("output_tokens") ?? this.output;
    this.sawUsage = true;
  }

  private base(): Omit<ChatChunk, "choices"> {
    return { id: this.id, object: "chat.completion.chunk", created: this.created, model: this.model };
  }

  private chunk(delta: Record<string, unknown>, finish: string | null = null): ChatChunk {
    if (!this.sentRole) {
      delta = { role: "assistant", ...delta };
      this.sentRole = true;
    }
    return { ...this.base(), choices: [{ index: 0, delta, finish_reason: finish }] };
  }
}

export function aggregate(chunks: ChatChunk[]): Record<string, unknown> {
  let content = "";
  let finish: string | null = null;
  let usage: ChatUsage | undefined;
  const calls: { id: string; type: "function"; function: { name: string; arguments: string } }[] = [];
  const head = chunks[0];
  for (const c of chunks) {
    if (c.usage) usage = c.usage;
    const choice = c.choices[0];
    if (!choice) continue;
    if (choice.finish_reason) finish = choice.finish_reason;
    const delta = choice.delta as {
      content?: string;
      tool_calls?: { index: number; id?: string; function?: { name?: string; arguments?: string } }[];
    };
    if (delta.content) content += delta.content;
    for (const tc of delta.tool_calls ?? []) {
      const slot = (calls[tc.index] ??= { id: "", type: "function", function: { name: "", arguments: "" } });
      if (tc.id) slot.id = tc.id;
      if (tc.function?.name) slot.function.name = tc.function.name;
      if (tc.function?.arguments) slot.function.arguments += tc.function.arguments;
    }
  }
  return {
    id: head?.id ?? "chatcmpl-anthropic",
    object: "chat.completion",
    created: head?.created ?? Math.floor(Date.now() / 1000),
    model: head?.model ?? "",
    choices: [{
      index: 0,
      message: { role: "assistant", content: content || null, ...(calls.length ? { tool_calls: calls } : {}) },
      finish_reason: finish ?? "stop",
    }],
    ...(usage ? { usage } : {}),
  };
}
