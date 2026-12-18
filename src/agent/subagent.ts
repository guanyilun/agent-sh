/** Compatibility API for focused runs on the shared ash engine. */
import type { BusEvents, EventBus } from "../core/event-bus.js";
import type { ChatCompletionMessageParam, LlmClient } from "./llm-client.js";
import type { ToolDefinition } from "./types.js";
import type { AgentRunOptions } from "./run-contract.js";
import { createAgentHost, ashEngine } from "../runtime/index.js";
import { subagentCompaction } from "./subagent-compaction.js";

export interface SubagentOptions {
  /** LLM client to use. */
  llmClient: LlmClient;
  /** Working directory (defaults to process.cwd() for standalone callers). */
  cwd?: string;
  /** Tools available to the subagent. */
  tools: ToolDefinition[];
  /** System prompt for this subagent. */
  systemPrompt: string;
  /** The task to perform. */
  task: string;
  /** Model override (optional, defaults to llmClient's model). */
  model?: string;
  /** Event bus for TUI events (optional — silent if omitted). */
  bus?: EventBus;
  /** Abort signal for cancellation. */
  signal?: AbortSignal;
  /** Max tool loop iterations (default 20). */
  maxIterations?: number;
  /**
   * Ambient context rebuilt per iteration, same shape the parent's
   * streamResponse uses. If provided, the subagent sees budget,
   * metacognitive signals, in-flight siblings, etc.
   */
  dynamicContext?: string | (() => string);
  /**
   * Per-subagent completion-token budget. When the cumulative
   * completion_tokens across iterations exceeds this, the subagent
   * terminates gracefully on the next iteration. We deliberately don't
   * count prompt tokens: the full history is resent each iteration, so
   * prompt-inclusive counting double-charges context and makes a budget
   * of N exhaust after O(log N) tool calls. Completion tokens measure
   * the work the subagent actually produces. The parent's daily budget
   * still sees real prompt+completion via onUsage.
   */
  budgetTokens?: number;
  /**
   * Invoked after every streamed LLM response with its usage totals.
   * The parent uses this to forward to its event bus so global budget
   * tracking stays accurate.
   */
  onUsage?: (usage: SubagentUsage) => void;
  reasoningParams?: Record<string, unknown>;
  /** The model's context window in tokens.  When known, the conversation is
   *  compacted once it fills `autoCompactThreshold` of it; when unknown, only a
   *  provider's context-overflow error compacts it (a guessed window would
   *  compact long tool runs far too early). */
  contextWindow?: number;
  /** Send each assistant turn's reasoning back on later requests (default true).  A model that does not need it
   *  (its template ignores earlier reasoning, or quality holds without it) can turn it off: echoed reasoning is
   *  usually most of a long tool run's context. */
  echoReasoning?: boolean;
  /** The model's declared reasoning levels (settings.json, providers.<p>.models[].reasoningLevels).  A retry after
   *  a reply cut at max_tokens lowers the effort only through these, so it never asks for a level the provider rejects. */
  reasoningLevels?: string[];
  /** Fraction of the context window that triggers compaction (default 0.8). */
  autoCompactThreshold?: number;
  outMeta?: SubagentRunMeta;
  /** Each message as it joins the subagent's conversation, e.g. for a transcript. */
  onMessage?: (message: SubagentMessage) => void;
  /** Checked after each round of tool calls; returning true ends the run. */
  shouldStop?: () => boolean;
  /** An earlier run's `outMeta.messages`; the task continues that conversation. */
  history?: ChatCompletionMessageParam[];
  /** Transport headers for every request of this run, e.g. the provider's cache-routing key (the codex provider
   *  turns its session header into `prompt_cache_key`).  A child host has no session, so the caller supplies them. */
  requestHeaders?: Record<string, string>;
  /** See AgentRunOptions.retryWindowMs (the caller's choice; unset keeps the fixed few attempts). */
  retryWindowMs?: number;
  /** See AgentRunOptions.retryFirstCall. */
  retryFirstCall?: boolean;
  /** See AgentRunOptions.firstByteTimeoutMs. */
  firstByteTimeoutMs?: number;
  /** Compact the run once its prompt passes this many tokens (subagent-compaction.ts: old tool output is cleared,
   *  then the middle of a very long run is cut), instead of only at `autoCompactThreshold` of a known context
   *  window.  Long tool-using runs re-send mostly old tool output; a lower trigger keeps prompts small. */
  contextTokens?: number;
  /** Messages from outside for the running agent (an overseer's note): polled between tool rounds; each returned text
   *  becomes one user message, once, kept in the history like a user's mid-turn message. */
  steer?: () => string[];
}

export interface SubagentUsage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  /** The part of prompt_tokens the provider served from its cache, when it says. */
  cached_tokens?: number;
  /** Why the response ended ("stop", "tool_calls", "length", ...) and its timing. */
  finish_reason?: string;
  duration_ms?: number;
  first_token_ms?: number;
}

export interface SubagentMessage {
  role: "user" | "assistant" | "tool";
  content: string;
  toolCalls?: { id?: string; name: string; arguments: string }[];
  toolName?: string;
  isError?: boolean;
  /** Tool results: the call they answer (with toolCalls[].id, a transcript can be turned back into a history). */
  callId?: string;
}

export interface SubagentRunMeta {
  degraded?: "budget" | "iterations" | null;
  tokensUsed?: number;
  mutatingToolExecuted?: boolean;
  /** The conversation so far, to pass as the next run's `history`. */
  messages?: ChatCompletionMessageParam[];
}

/** Run a focused, append-only conversation using the full agent engine. */
export async function runSubagent(opts: SubagentOptions): Promise<string> {
  const { llmClient, model, outMeta, bus, maxIterations = 20 } = opts;
  if (outMeta) {
    outMeta.degraded = null;
    outMeta.tokensUsed = 0;
    outMeta.mutatingToolExecuted = false;
  }
  // Real clients own their configuration; lightweight test clients need not fork.
  const client = typeof llmClient.fork === "function"
    ? llmClient.fork(model ? { model } : {})
    : llmClient;
  // The loop compacts at threshold x (window - reserve).  contextTokens sets that product directly; with no known
  // window a large nominal one carries it.
  const RESERVE = 8192;
  const window = opts.contextWindow ?? (opts.contextTokens ? 1_000_000 : undefined);
  const threshold = window && opts.contextTokens
    ? Math.min(opts.autoCompactThreshold ?? 0.8, opts.contextTokens / (window - RESERVE))
    : opts.autoCompactThreshold ?? 0.8;
  const host = await createAgentHost({
    cwd: opts.cwd ?? process.cwd(),
    settings: window
      ? { autoCompact: true, autoCompactThreshold: threshold, toolMode: "api" }
      : { autoCompact: false, toolMode: "api" },
    extensions: [ashEngine({
      client,
      model: { id: model ?? client.model, provider: "custom", echoReasoning: opts.echoReasoning ?? true,
               ...(window ? { contextWindow: window } : {}),
               ...(opts.reasoningLevels?.length ? { reasoningLevels: opts.reasoningLevels } : {}) },
      // The client already owns credentials; this endpoint only supplies the
      // legacy OpenAI-shaped usage decoder, including cache accounting.
      endpoint: {
        apiKey: "",
        extractCachedTokens: usage => (usage.prompt_tokens_details as { cached_tokens?: number } | undefined)?.cached_tokens ?? 0,
        ...(opts.requestHeaders ? { buildRequestHeaders: () => opts.requestHeaders! } : {}),
      },
      tools: opts.tools,
    }), subagentCompaction({ historyLength: opts.history?.length })],
  });
  const childBus = host.context.bus;
  const unsubscribers: (() => void)[] = [];
  let lastText = "";
  try {
    // Never share the parent's bus: lifecycle, usage and steering belong to the
    // child. Only the legacy rendering events cross this optional boundary.
    if (bus) {
      const forward = <K extends "agent:tool-started" | "agent:tool-output-chunk" | "agent:tool-completed">(name: K) => {
        const listener = (payload: BusEvents[K]) => {
          if (name === "agent:tool-completed") bus.emitTransform(name, payload);
          else bus.emit(name, payload);
        };
        childBus.on(name, listener);
        unsubscribers.push(() => childBus.off(name, listener));
      };
      forward("agent:tool-started");
      forward("agent:tool-output-chunk");
      forward("agent:tool-completed");
    }
    const runOptions: AgentRunOptions = {
      systemPrompt: opts.systemPrompt,
      history: opts.history,
      signal: opts.signal,
      maxIterations,
      budgetTokens: opts.budgetTokens,
      reasoningParams: opts.reasoningParams,
      dynamicContext: opts.dynamicContext,
      onUsage: (usage) => {
        if (outMeta) outMeta.tokensUsed = (outMeta.tokensUsed ?? 0) + usage.completion_tokens;
        opts.onUsage?.(usage);
      },
      onMessage: (message: SubagentMessage) => {
        if (message.role === "assistant" && message.content) lastText = message.content;
        opts.onMessage?.(message);
      },
      // Between tool rounds: stop if asked, else hand over what the outside has queued for this agent.
      shouldStop: opts.shouldStop || opts.steer ? async () => {
        if (await opts.shouldStop?.()) return true;
        for (const text of opts.steer?.() ?? []) host.context.call("agent:steer-active", text);
        return false;
      } : undefined,
      toolScheduling: "sequential" as const,
      // Compatibility callers expect thrown tools to fail the run and provider
      // errors without the interactive engine's provider/model decoration.
      throwToolErrors: true,
      rawErrors: true,
      retryWindowMs: opts.retryWindowMs,
      retryFirstCall: opts.retryFirstCall,
      firstByteTimeoutMs: opts.firstByteTimeoutMs,
    };
    const result = await host.run(opts.task, runOptions);
    const details = result.details;
    if (!details) throw new Error("Subagent engine returned no run details");
    const degraded = details.stopReason === "limited" && (details.limit === "budget" || details.limit === "iterations")
      ? details.limit : null;
    if (outMeta) {
      outMeta.degraded = degraded;
      outMeta.tokensUsed = details.usage.completion_tokens;
      outMeta.mutatingToolExecuted = details.mutatingToolExecuted;
      outMeta.messages = details.messages;
    }
    if (details.stopReason === "failed") throw new Error(details.error ?? result.error ?? "Subagent run failed");
    const text = details.finalText || lastText;
    if (degraded === "budget") {
      return text + `\n\n[Subagent terminated: completion-token budget (${opts.budgetTokens}) exhausted after ${details.usage.completion_tokens} completion tokens. Returning partial progress.]`;
    }
    if (degraded === "iterations") {
      return text + `\n\n[Subagent terminated: max iterations (${maxIterations}) reached. Returning partial progress.]`;
    }
    return text;
  } finally {
    for (const unsubscribe of unsubscribers) unsubscribe();
    await host.dispose();
  }
}
