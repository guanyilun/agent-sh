import type { ExtensionContext } from "agent-sh/types";
import type { MultiSessionStore } from "./multi-session-store.js";
import type { Capture } from "./capture.js";
import type { AgentShMessage as AgentMessage } from "agent-sh/session-store";
import { IMAGE_TOKENS } from "agent-sh/utils/token-estimate.js";

const KEEP_RECENT_TOKEN_BUDGET = 20_000;
const FORCE_KEEP_RECENT_TOKEN_BUDGET = 4_000;
const APPROX_TOKENS_PER_CHAR = 0.25;

export function pickBudget(opts: { force?: boolean; target?: number } | undefined): number {
  if (opts?.force) return FORCE_KEEP_RECENT_TOKEN_BUDGET;
  const target = opts?.target ?? 0;
  if (target > 0) return Math.max(target, FORCE_KEEP_RECENT_TOKEN_BUDGET);
  return KEEP_RECENT_TOKEN_BUDGET;
}

export function registerCompaction(
  ctx: ExtensionContext,
  getStore: () => MultiSessionStore,
  capture: Capture,
): void {
  ctx.define("ashi:compact:build-summary", (_evicted: AgentMessage[]): string | null => null);

  ctx.advise("conversation:compact", async (_next: (...a: unknown[]) => unknown, opts: unknown) => {
    await capture.flush();
    const messages = ctx.call("conversation:get-messages") as AgentMessage[] | undefined;
    if (!messages || messages.length < 4) return null;

    const o = (opts ?? {}) as { force?: boolean; target?: number };
    const budget = pickBudget(o);
    const minCut = o.force ? 1 : 2;
    const cutIdx = findCutPoint(messages, budget);
    if (cutIdx < minCut) return null;

    const firstKeptId = capture.getEntryIdAt(cutIdx);
    if (!firstKeptId) {
      ctx.bus.emit("ui:error", { message: "compaction: kept-message has no on-disk entry; aborting" });
      return null;
    }

    const older = messages.slice(0, cutIdx);
    const tokensBefore = (ctx.call("conversation:estimate-prompt-tokens") as number) ?? 0;
    const customSummary = (await ctx.call("ashi:compact:build-summary", older)) as string | null | undefined;

    const store = getStore().current();
    await store.appendCompaction(firstKeptId, tokensBefore, customSummary ?? undefined);

    // Take messages and ids from one rebuild so capture's index→id map can't drift.
    const { messages: rebuilt, entryIds } = store.buildBranchWithIds();
    ctx.call("conversation:replace-messages", rebuilt);
    capture.resetTo(entryIds);

    const tokensAfter = (ctx.call("conversation:estimate-prompt-tokens") as number) ?? 0;
    return { before: tokensBefore, after: tokensAfter, evictedCount: older.length };
  });
}

export function findCutPoint(messages: AgentMessage[], tokenBudget: number): number {
  let acc = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    acc += estimateMessageTokens(messages[i]!);
    if (acc >= tokenBudget) {
      for (let cut = i; cut < messages.length; cut++) if (isSafeCutPoint(messages, cut)) return cut;
      // Mid tool loop nothing after i is safe; keep more rather than cut past the end.
      for (let cut = i - 1; cut > 0; cut--) if (isSafeCutPoint(messages, cut)) return cut;
      return 0;
    }
  }
  return 0;
}

export function isSafeCutPoint(messages: AgentMessage[], idx: number): boolean {
  const m = messages[idx];
  if (!m) return true;
  if (m.role === "tool") return false;
  return !(m.role === "assistant" && m.tool_calls && m.tool_calls.length > 0);
}

export function estimateMessageTokens(m: AgentMessage): number {
  let chars = 0;
  let images = 0;
  if (typeof m.content === "string") chars += m.content.length;
  else if (Array.isArray(m.content)) {
    for (const part of m.content as Array<{ type?: string; text?: string }>) {
      if (part.type === "image_url") images++;
      else if (typeof part.text === "string") chars += part.text.length;
    }
  }
  if (m.role === "assistant" && m.tool_calls) {
    for (const t of m.tool_calls) {
      if (t.type === "function") chars += t.function.arguments.length;
    }
  }
  return Math.ceil(chars * APPROX_TOKENS_PER_CHAR) + images * IMAGE_TOKENS + 20;
}
