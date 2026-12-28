import type { ExtensionContext, ToolDefinition } from "agent-sh/types";
import type { AgentShMessage, SessionStore } from "agent-sh/session-store";

const guidance = "When a compacted summary lacks a detail you need, use conversation_recall before guessing. Search for a phrase or browse, then expand a message by turn_id.";

export function registerRecall(ctx: ExtensionContext, current: () => SessionStore): void {
  ctx.agent?.registerTool(createRecallTool(current));
  ctx.agent?.registerInstruction("ashi-recall", guidance);
}

// Only expose conversation text and tool calls. Exclude reasoning, private
// shell exchanges, renderer metadata and binary attachments.
function messageText(message: AgentShMessage): string {
  const content = message.content;
  const text = typeof content === "string" ? content : (content ?? [])
    .map(part => part.type === "text" ? part.text : "[non-text attachment]").join("\n");
  if (message.role !== "assistant" || !message.tool_calls?.length) return text;
  return [text, ...message.tool_calls.map(call => JSON.stringify(call))].join("\n");
}

export function createRecallTool(current: () => SessionStore): ToolDefinition {
  return {
    name: "conversation_recall",
    displayName: "recall",
    readOnly: true,
    description: "Recover saved messages on the active session branch, including compacted history. Browse or search newest first, then expand by ID. Follow the returned offset for more.",
    input_schema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["browse", "search", "expand"] },
        query: { type: "string", description: "Case-insensitive literal text for search." },
        turn_id: { type: "string", description: "Message ID to expand, without brackets." },
        offset: { type: "integer", minimum: 0, description: "Results to skip, or character offset for expand." },
        limit: { type: "integer", minimum: 1, description: "Browse/search results (max 25), or characters for expand (max 12000)." },
      },
      required: ["action"],
    },
    getDisplayInfo: () => ({ kind: "search", icon: "⟲" }),
    formatCall: args => [args.action, args.query ?? args.turn_id].filter(Boolean).join(" "),
    async execute({ action, query, turn_id, offset = 0, limit }) {
      const error = (content: string) => ({ content, exitCode: 1, isError: true });
      const ok = (content: string) => ({ content, exitCode: 0, isError: false });
      const max = action === "expand" ? 12000 : 25;
      const size = limit ?? max;
      if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0 ||
          typeof size !== "number" || !Number.isSafeInteger(size) || size < 1) {
        return error("Use integer offset >= 0 and limit >= 1.");
      }
      const count = Math.min(max, size);
      const branch = current().getBranch();
      if (action === "expand") {
        const entry = branch.find(e => e.id === turn_id);
        if (entry?.type !== "message") return error("Unknown turn_id on this branch. Browse or search for an ID.");
        const text = messageText(entry.message);
        const end = offset + count;
        const more = end < text.length ? ` (continue with offset=${end})` : "";
        return ok(`[${entry.id}] ${entry.message.role}${more}\n${text.slice(offset, end)}`);
      }
      if (action !== "browse" && action !== "search") return error("Choose browse, search or expand.");
      const needle = action === "search" && typeof query === "string" ? query.toLowerCase() : "";
      if (action === "search" && !needle.trim()) return error("Search requires a non-empty query.");
      const lines: string[] = [];
      let skipped = 0;
      for (const entry of branch.reverse()) {
        if (entry.type !== "message") continue;
        const text = messageText(entry.message);
        const hit = needle ? text.toLowerCase().indexOf(needle) : 0;
        if (hit < 0 || skipped++ < offset) continue;
        if (lines.length === count) {
          lines.push(`Continue with offset=${offset + count}`);
          break;
        }
        const start = Math.max(0, hit - 80);
        const excerpt = text.slice(start, start + 300).replace(/\s+/g, " ");
        lines.push(`[${entry.id}] ${entry.message.role}: ${start ? "…" : ""}${excerpt}${text.length > start + 300 ? "…" : ""}`);
      }
      return ok(lines.join("\n") || "No matching messages on this branch.");
    },
  };
}
