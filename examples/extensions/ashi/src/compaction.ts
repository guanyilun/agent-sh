import type { ExtensionContext } from "agent-sh/types";
import type { MultiSessionStore } from "./multi-session-store.js";
import type { Capture } from "./capture.js";
import type { SessionStore, AgentShMessage as AgentMessage } from "agent-sh/session-store";
import { estimateMessagesTokens } from "agent-sh/utils/token-estimate.js";

const KEEP_RECENT_TOKEN_BUDGET = 20_000;
const FORCE_KEEP_RECENT_TOKEN_BUDGET = 4_000;

export function pickBudget(opts: { force?: boolean; target?: number } | undefined): number {
  if (opts?.force) return FORCE_KEEP_RECENT_TOKEN_BUDGET;
  const target = opts?.target ?? 0;
  if (target > 0) return Math.max(target, FORCE_KEEP_RECENT_TOKEN_BUDGET);
  return KEEP_RECENT_TOKEN_BUDGET;
}

export function buildLiveBranch(store: SessionStore) {
  const branch = store.buildBranchWithIds();
  if (branch.entryIds[0] === null) {
    const summary = branch.messages[0]!;
    summary.content += "\nUse conversation_recall to search or browse omitted messages, or expand a bracketed message ID with turn_id.";
  }
  return branch;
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
    const { messages: rebuilt, entryIds } = buildLiveBranch(store);
    ctx.call("conversation:replace-messages", rebuilt);
    capture.resetTo(entryIds);

    const tokensAfter = (ctx.call("conversation:estimate-prompt-tokens") as number) ?? 0;
    return { before: tokensBefore, after: tokensAfter, evictedCount: older.length };
  });
}

export function findCutPoint(messages: AgentMessage[], tokenBudget: number): number {
  let acc = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    acc += estimateMessagesTokens([messages[i]!]);
    if (acc >= tokenBudget) {
      for (let cut = i; cut < messages.length; cut++) if (isSafeCutPoint(messages, cut)) return cut;
      // Only tool results after i: keep their call too rather than cut past the end.
      for (let cut = i - 1; cut > 0; cut--) if (isSafeCutPoint(messages, cut)) return cut;
      return 0;
    }
  }
  return 0;
}

/** A tool result can't lead the kept span: its call would be cut away. */
export function isSafeCutPoint(messages: AgentMessage[], idx: number): boolean {
  return messages[idx]?.role !== "tool";
}
