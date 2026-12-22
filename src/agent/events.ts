/** Agent-protocol events. Speak this to be a backend; consume it to be a frontend. */
import type { ContentBlock } from "../core/event-bus.js";
import type { Model, ProviderRegistration } from "./host-types.js";
import type { ImageContent, ToolDefinition, ToolResultDisplay } from "./types.js";

export interface AgentIdentity {
  name: string;
  version: string;
  model?: string;
  provider?: string;
  contextWindow?: number;
}

/** Live state of one delegated unit of work (a subagent, a workflow step); each update is a full snapshot. */
export interface TaskSnapshot {
  /** Unique for the process; later snapshots with the same id replace earlier ones. */
  id: string;
  /** The tool call that started it, when it runs inside one. */
  toolCallId?: string;
  /** Started in the background: its tool call has already returned. */
  background?: boolean;
  label: string;
  model?: string;
  status: "queued" | "running" | "done" | "failed" | "cancelled" | "stopped";
  /** What it is doing now, e.g. its latest tool call; on failure or stop, why. */
  activity?: string;
  tokens: number;
  startedAt: number;
  endedAt?: number;
}

/** One message of a task's conversation, from `ctx.call("agent:task-transcript", id)` when its producer keeps one. */
export interface TaskMessage {
  role: "user" | "assistant" | "tool";
  content: string;
  toolCalls?: { id?: string; name: string; arguments: string }[];
  toolName?: string;
  isError?: boolean;
}

declare module "../core/event-bus.js" {
  interface BusEvents {
    /** Sync pipe: extensions append core tool names; unioned with settings.coreTools. */
    "agent:core-tools:collect": { names: string[] };

    "agent:providers": { providers: ProviderRegistration[] };
    "agent:providers:changed": Record<string, never>;
    "provider:configure": {
      id: string;
      reasoningParams?: (level: string, model?: string) => Record<string, unknown>;
      cacheTokens?: (usage: Record<string, unknown>) => number | undefined;
      requestHeaders?: (info: { sessionId?: string }) => Record<string, string>;
    };

    "agent:models-changed": Record<string, never>;
    "config:switch-provider": { provider: string };

    "agent:info": AgentIdentity;
    "agent:tools": { tools: ToolDefinition[] };
    /** Filter point: the assembled tool list as the model will see it, after getTools(). */
    "agent:tools:visible": { tools: ToolDefinition[] };
    "agent:instructions": { instructions: Array<{ name: string; text: string }> };
    "agent:skills": { skills: Array<{ name: string; description: string; filePath: string }> };

    "agent:submit": { query: string; images?: ImageContent[] };
    "agent:cancel-request": { silent?: boolean };
    "agent:append-user-message": { text: string };
    // Optional id: re-steer with a pending id edits it; cancel by id removes it.
    "agent:steer": { text: string; images?: ImageContent[]; id?: string };
    "agent:steer-cancel": { id?: string };
    "agent:steer-queued": { text: string; id?: string; depth: number };
    "agent:steer-consumed": { text: string; id?: string; depth: number };
    "agent:steer-dropped": { texts: string[]; ids?: Array<string | undefined>; reason: "cancelled" | "aborted" };
    "agent:query": { query: string };
    "agent:reset-session": Record<string, never>;
    "agent:compact-request": Record<string, never>;

    "agent:thinking-chunk": { text: string };
    "agent:response-chunk": { blocks: ContentBlock[] };
    "agent:response-done": { response: string };
    "agent:usage": { prompt_tokens: number; completion_tokens: number; total_tokens: number; cached_prompt_tokens?: number };

    "agent:processing-start": Record<string, never>;
    "agent:processing-done": Record<string, never>;
    /** Pipe: extensions add work still in flight between turns (e.g. background subagents); `-p` waits for 0. */
    "agent:pending-work": { count: number };
    /** Emit when that count may have changed. */
    "agent:pending-work-changed": Record<string, never>;
    /** Background job counts changed (started, finished, read or cleared). */
    "agent:jobs-changed": { running: number; unread: number };
    /** A subagent or workflow step changed state; frontends render these as live rows. */
    "agent:task-update": TaskSnapshot;
    /** Move running tool calls to the background; omit the id for every running call. */
    "agent:tool-detach": { toolCallId?: string };
    "agent:cancelled": Record<string, never>;
    "agent:error": { message: string };

    "agent:tool-call": { tool: string; args: Record<string, unknown> };
    "agent:tool-output": {
      tool: string;
      output: string;
      exitCode: number | null;
    };
    "agent:tool-batch": {
      groups: Array<{
        kind: string;
        tools: Array<{ name: string; displayDetail?: string }>;
      }>;
    };
    "agent:tool-batch-complete": {
      results: Array<{ name: string; isError: boolean; errorSummary?: string }>;
    };
    "agent:tool-started": {
      title: string;
      /** Canonical tool name; `title` is the display label and may differ. */
      name?: string;
      toolCallId?: string;
      kind?: string;
      icon?: string;
      locations?: { path: string; line?: number | null }[];
      rawInput?: unknown;
      displayDetail?: string;
      /** highlight.js identifier for rawInput.source. */
      sourceLanguage?: string;
      batchIndex?: number;
      batchTotal?: number;
    };
    "agent:tool-completed": {
      toolCallId?: string;
      exitCode: number | null;
      rawOutput?: unknown;
      kind?: string;
      resultDisplay?: ToolResultDisplay;
    };
    "agent:tool-output-chunk": { chunk: string; toolCallId?: string };

    "tool:interactive-start": Record<string, never>;
    "tool:interactive-end": Record<string, never>;

    "agent:subagent-started": { taskId: string; task: string };
    "agent:subagent-completed": { taskId: string; task: string; result: string; isError: boolean };

    "agent:terminal-intercept": {
      command: string;
      cwd: string;
      intercepted: boolean;
      output: string;
    };

    "conversation:message-appended": {
      role: "user" | "assistant" | "tool" | "system";
      content: string;
      toolName?: string;
      toolArgs?: Record<string, unknown>;
      isError?: boolean;
    };
    "conversation:after-compact": {
      beforeTokens: number;
      afterTokens: number;
      evictedCount: number;
    };

    "context:get-stats": {
      activeTokens: number;
      totalTokens: number;
      budgetTokens: number;
    };
    "context:snapshot": {
      messages: unknown[];
      contextWindow: number;
      activeTokens: number;
      skipTokens?: boolean;
    };
    "context:compact": {
      strategy?:
        | { kind: "two-tier-pin"; target: number; keepRecent?: number; force?: boolean }
        | { kind: "rewind"; toIndex: number }
        | { kind: "replace"; messages: unknown[] };
      stats?: { before: number; after: number; evictedCount: number };
    };

    "config:switch-model": { id: string; provider: string };
    "config:get-models": { models: Model[]; active: Model | null };
    "config:set-thinking": { level: string };
    "config:get-thinking": { level: string; levels: string[]; supported: boolean };

    "llm:request": {
      messages: unknown[];
      tools?: unknown;
      model?: string;
      max_tokens?: number;
      reasoning_effort?: string;
    };
    "llm:chunk": { chunk: unknown };
  }
}

export {};
