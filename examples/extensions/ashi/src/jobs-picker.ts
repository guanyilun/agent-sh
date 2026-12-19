import { duration, type Job } from "agent-sh/utils/jobs.js";
import { theme, type ThemeColor } from "./theme.js";

const STATUS: Record<Job["status"], { icon: string; color: ThemeColor }> = {
  running: { icon: "⧗", color: "warning" },
  done: { icon: "✓", color: "success" },
  failed: { icon: "✗", color: "error" },
  cancelled: { icon: "⊘", color: "muted" },
};

const OUTPUT_LINES = 30;

export function jobState(job: Job): string {
  if (job.status === "running") {
    return `running ${duration(job)}${job.lastProgress ? ` · ${job.lastProgress}` : ""}`;
  }
  return `${job.status} after ${duration(job)}${job.read ? "" : " · unread"}`;
}

/** One picker row: status icon, number, label, and state. */
export function formatJobRow(job: Job): string {
  const { icon, color } = STATUS[job.status];
  return `${theme.fg(color, icon)} #${job.id} ${job.label}  ${theme.fg("muted", jobState(job))}`;
}

/** Header plus the last lines of a job's output: its result once finished, output so far while running. */
export function formatJobOutput(job: Job, sofar: string): string[] {
  const { icon, color } = STATUS[job.status];
  const text = job.status === "running" ? sofar : job.result;
  const lines = text.replace(/\s+$/, "").split("\n");
  const shown = lines.slice(-OUTPUT_LINES);
  const header = `${theme.fg(color, icon)} ${theme.fg("toolTitle", `#${job.id} ${job.label}`)}  ${theme.fg("muted", jobState(job))}`;
  if (!text.trim()) return [header, theme.fg("muted", job.status === "running" ? "  (no output yet)" : "  (no output)")];
  const body = shown.map((l) => theme.fg("muted", `  ${l}`));
  if (lines.length > shown.length) body.unshift(theme.fg("muted", `  … ${lines.length - shown.length} earlier lines`));
  return [header, ...body];
}
