import { buildLiveBranch } from "./compaction.js";
import type { ExtensionContext } from "agent-sh/types";
import type { MultiSessionStore } from "./multi-session-store.js";
import type { Capture } from "./capture.js";

export function registerForkCommands(
  ctx: ExtensionContext,
  getStore: () => MultiSessionStore,
  openTreePicker: () => Promise<void>,
  rebuildChat: () => Promise<void>,
  capture: Capture,
): void {
  const { bus } = ctx;

  ctx.registerCommand("fork", "Pick a past user message to edit, or a branch tip to switch to", async (args) => {
    const arg = args.trim();
    if (arg === "") {
      await openTreePicker();
      return;
    }
    const matches = getStore().current().getAllEntries().filter((e) => e.id.startsWith(arg));
    if (matches.length === 0) {
      bus.emit("ui:error", { message: `fork: no entry matches "${arg}"` });
      return;
    }
    if (matches.length > 1) {
      bus.emit("ui:error", { message: `fork: ambiguous prefix "${arg}" matches ${matches.length} entries` });
      return;
    }
    const target = matches[0]!;
    getStore().current().setActiveLeaf(target.id);
    applyBranchMessages(ctx, getStore, capture);
    bus.emit("ui:info", { message: `fork: rewound to ${target.id}` });
    await rebuildChat();
  });
}

export function applyBranchMessages(
  ctx: ExtensionContext,
  getStore: () => MultiSessionStore,
  capture: Capture,
): void {
  const store = getStore().current();
  const { messages, entryIds } = buildLiveBranch(store);
  ctx.call("conversation:replace-messages", messages);

  // replace-messages no-ops until the agent backend is active; seeding then desyncs
  // capture's baseline against an empty conversation and silently drops later turns.
  const live = ctx.call("conversation:get-messages") as unknown[] | undefined;
  if ((live?.length ?? 0) !== messages.length) {
    throw new Error(
      `applyBranchMessages: conversation not seeded (live ${live?.length ?? 0} vs ${messages.length}); call after the agent backend is active`,
    );
  }

  capture.resetTo(entryIds);
}
