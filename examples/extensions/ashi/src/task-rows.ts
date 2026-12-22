/** One line per subagent (agent:task-update snapshots), for tool blocks and the background dock. */
import type { TaskSnapshot } from "agent-sh/agent";
import { theme, type ThemeColor } from "./theme.js";

export type { TaskSnapshot };

const STATUS: Record<TaskSnapshot["status"], { icon: string; color: ThemeColor }> = {
  queued: { icon: "○", color: "muted" },
  running: { icon: "⧗", color: "warning" },
  done: { icon: "✓", color: "success" },
  failed: { icon: "✗", color: "error" },
  cancelled: { icon: "⊘", color: "muted" },
  stopped: { icon: "◐", color: "warning" },
};

/** Rows shown before the rest fold into a count; running and queued ones always show. */
const MAX_ROWS = 8;

export const isLive = (t: TaskSnapshot): boolean => t.status === "queued" || t.status === "running";

export function formatTokens(n: number): string {
  if (n < 1000) return String(n);
  if (n < 10_000) return `${(n / 1000).toFixed(1)}k`;
  if (n < 1_000_000) return `${Math.round(n / 1000)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}

export function formatElapsed(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s`;
}

function clip(s: string, max: number): string {
  if (max <= 0) return "";
  return s.length <= max ? s : max === 1 ? "…" : s.slice(0, max - 1) + "…";
}

/** `⧗ critic  sonnet  grep: foo  12k · 41s`, fitted to `width` by clipping the activity, then the model. */
export function formatTaskRow(t: TaskSnapshot, width: number, now = Date.now()): string {
  const { icon, color } = STATUS[t.status];
  const tail = `${t.tokens ? `${formatTokens(t.tokens)} tok · ` : ""}${t.status === "queued" ? "queued" : formatElapsed((t.endedAt ?? now) - t.startedAt)}`;
  const label = clip(t.label.replace(/\s+/g, " "), 24);
  let model = t.model ? clip(t.model, 24) : "";
  const activity = (t.activity ?? (t.status === "running" ? "thinking…" : "")).replace(/\s+/g, " ").trim();
  // icon, spaces between the parts
  const fixed = 2 + label.length + 2 + tail.length;
  if (fixed + (model ? model.length + 2 : 0) > width) model = "";
  const room = width - fixed - (model ? model.length + 2 : 0) - 2;
  const act = room >= 8 ? clip(activity, room) : "";
  const parts = [
    `${theme.fg(color, icon)} ${theme.fg("toolTitle", label)}`,
    model && theme.fg("accent", model),
    act && theme.fg(t.status === "failed" ? "error" : "muted", act),
    theme.fg("muted", tail),
  ].filter(Boolean);
  return parts.join("  ");
}

/** Rows for one tool call's subagents: live ones always, finished ones up to a cap unless expanded. */
export function formatTaskRows(tasks: TaskSnapshot[], width: number, expanded: boolean, now = Date.now()): string[] {
  if (tasks.length === 0) return [];
  const live = tasks.filter(isLive);
  const ended = tasks.filter((t) => !isLive(t));
  const room = expanded ? Infinity : Math.max(0, MAX_ROWS - live.length);
  // Keep the most recently finished, in their original order.
  const shownEnded = ended.length > room ? ended.slice(ended.length - room) : ended;
  const shown = new Set([...live, ...shownEnded]);
  const rows = tasks.filter((t) => shown.has(t)).map((t) => formatTaskRow(t, width, now));
  const hidden = ended.length - shownEnded.length;
  if (hidden > 0) rows.unshift(theme.fg("muted", `… ${hidden} earlier finished`));
  return rows;
}

/** `3 agents · 2 done · 1 failed · 45k tok` for a call whose rows are folded away. */
export function formatTaskSummary(tasks: TaskSnapshot[]): string {
  const count = (s: TaskSnapshot["status"]) => tasks.filter((t) => t.status === s).length;
  const tokens = tasks.reduce((n, t) => n + t.tokens, 0);
  const parts = [`${tasks.length} ${tasks.length === 1 ? "agent" : "agents"}`];
  for (const s of ["running", "queued", "done", "stopped", "failed", "cancelled"] as const) {
    const n = count(s);
    if (n) parts.push(`${n} ${s}`);
  }
  if (tokens) parts.push(`${formatTokens(tokens)} tok`);
  return parts.join(" · ");
}
