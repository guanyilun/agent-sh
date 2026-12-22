/** A subagent's conversation as a static scrollback block: its task, prose, tool calls and the head of each result. */
import type { TaskMessage } from "agent-sh/agent";
import { theme } from "./theme.js";
import { formatTaskRow, type TaskSnapshot } from "./task-rows.js";

export type { TaskMessage };

const TASK_LINES = 6;
const RESULT_LINES = 3;
/** Past this the oldest lines give way to a count. */
const MAX_LINES = 400;

const ARG_KEYS = ["command", "path", "file_path", "pattern", "query", "url", "description", "task"];

/** The one argument that says what a call did (`grep: needle`), else its compacted JSON. */
export function describeArgs(raw: string): string {
  let args: unknown;
  try { args = JSON.parse(raw); } catch { return compact(raw); }
  if (!args || typeof args !== "object") return compact(String(args ?? ""));
  const obj = args as Record<string, unknown>;
  const key = ARG_KEYS.find((k) => typeof obj[k] === "string" && obj[k]);
  return compact(key ? String(obj[key]) : JSON.stringify(obj));
}

function compact(s: string, max = 120): string {
  const c = s.replace(/\s+/g, " ").trim();
  return c.length > max ? c.slice(0, max - 1) + "…" : c;
}

function head(text: string, n: number): { lines: string[]; more: number } {
  const lines = text.replace(/\s+$/, "").split("\n");
  return { lines: lines.slice(0, n), more: Math.max(0, lines.length - n) };
}

export function formatTaskTranscript(task: TaskSnapshot, messages: TaskMessage[], width: number): string[] {
  const out: string[] = [];
  const muted = (s: string) => theme.fg("muted", s);
  messages.forEach((m, i) => {
    if (m.role === "user") {
      const { lines, more } = head(m.content, TASK_LINES);
      const tag = i === 0 ? "task" : "steer";
      lines.forEach((l, j) => out.push(j === 0 ? `${theme.fg("accent", `${tag} ›`)} ${l}` : `       ${l}`));
      if (more) out.push(muted(`       … ${more} more lines`));
    } else if (m.role === "assistant") {
      if (m.content.trim()) out.push("", ...m.content.replace(/\s+$/, "").split("\n"));
      for (const c of m.toolCalls ?? []) out.push(`${theme.fg("toolTitle", `▸ ${c.name}`)} ${muted(describeArgs(c.arguments))}`);
    } else {
      const { lines, more } = head(m.content, RESULT_LINES);
      const color = m.isError ? "error" : "muted";
      lines.forEach((l, j) => out.push(theme.fg(color, `${j === 0 ? "  └ " : "    "}${l}`)));
      if (more) out.push(muted(`    … ${more} more lines`));
    }
  });
  const dropped = Math.max(0, out.length - MAX_LINES);
  const body = dropped ? [muted(`… ${dropped} earlier lines`), ...out.slice(dropped)] : out;
  const live = task.status === "queued" || task.status === "running";
  const footer = live ? [muted("(still running: /tasks again for more)")] : [];
  return [formatTaskRow(task, width), ...(messages.length ? body : [muted("(no messages yet)")]), ...footer];
}
