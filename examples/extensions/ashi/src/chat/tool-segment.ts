import type { ContainerView, RenderNode, RenderNodes, TextView } from "../renderer.js";
import { segmentsToString, type Segment } from "../schema.js";
import { formatTaskRows, type TaskSnapshot } from "../task-rows.js";

interface SegmentCall {
  kind: string;
  name: string;
  detail: string;
  done: boolean;
  failed: boolean;
  summary?: string;
  tasks?: TaskSnapshot[];
}

const SHORT_TOOL_NAMES: Record<string, string> = {
  read_file: "read",
  edit_file: "edit",
  write_file: "write",
};

/** Tail-biased middle truncation: keeps the end (e.g. a filename) visible. */
function truncateMiddle(s: string, max: number): string {
  if (max <= 0) return "";
  s = s.replace(/\s+/g, " ").trim();
  if (s.length <= max) return s;
  // Commands read best from the start; paths from the end.
  if (s.startsWith("$ ")) return s.slice(0, max - 1) + "…";
  if (max === 1) return "…";
  const keep = max - 1;
  const tail = Math.ceil(keep * 0.65);
  return s.slice(0, keep - tail) + "…" + s.slice(s.length - tail);
}

const textLen = (segs: Segment[]): number =>
  segs.reduce((n, s) => n + (typeof s === "string" ? s : s.text).length, 0);

/** The tool calls between two pieces of assistant prose, folded to a header and the latest call until expanded. */
export class ToolSegment {
  readonly node: RenderNode;
  /** Detailed nodes (groups, call/result pairs) go here; shown only when expanded. */
  readonly body: ContainerView;
  private container: ContainerView;
  private summary: RenderNode;
  private text: TextView;
  private calls: SegmentCall[] = [];
  private byId = new Map<string, SegmentCall>();
  private expanded: boolean;

  constructor(nodes: RenderNodes, expanded = false) {
    this.container = nodes.container();
    this.node = this.container.node;
    this.body = nodes.container();
    const head = nodes.container();
    head.addChild(nodes.spacer(1));
    this.text = nodes.text({ paddingX: 1 });
    this.repaint();
    head.addChild(this.text.node);
    this.summary = head.node;
    this.expanded = expanded;
    this.container.addChild(expanded ? this.body.node : this.summary);
  }

  addCall(id: string, kind: string, name: string, detail: string): void {
    const call: SegmentCall = { kind: kind || "other", name, detail, done: false, failed: false };
    this.calls.push(call);
    if (id) this.byId.set(id, call);
    this.repaint();
  }

  complete(id: string, exitCode: number | null, summary?: string): void {
    const call = this.byId.get(id);
    if (!call) return;
    call.done = true;
    call.failed = exitCode !== null && exitCode !== 0;
    call.summary = summary;
    this.repaint();
  }

  /** Subagent rows for a call, shown under it while it is the latest. */
  setTasks(id: string, tasks: TaskSnapshot[]): void {
    const call = this.byId.get(id);
    if (!call) return;
    call.tasks = tasks;
    this.repaint();
  }

  setExpanded(expanded: boolean): void {
    if (this.expanded === expanded) return;
    this.expanded = expanded;
    this.container.clear();
    this.container.addChild(expanded ? this.body.node : this.summary);
  }

  // Re-setting the render fn drops the text node's width cache.
  private repaint(): void {
    this.text.setRenderFn((width) => this.lines(Math.max(1, width - 2)));
  }

  private lines(width: number): string[] {
    const n = this.calls.length;
    if (n === 0) return [];
    const ok = this.calls.filter((c) => c.done && !c.failed).length;
    const failed = this.calls.filter((c) => c.failed).length;
    const header: Segment[] = [
      { text: "▶", style: { color: "warning" } }, " ",
      { text: "tools", style: { bold: true, color: "toolTitle" } }, "  ",
      { text: n === 1 ? "1 call" : `${n} calls`, style: { color: "muted" } },
    ];
    if (ok > 0) header.push("  ", { text: `✓ ${ok}`, style: { color: "success" } });
    if (failed > 0) header.push("  ", { text: `✗ ${failed}`, style: { color: "error" } });
    const latest = this.calls[n - 1]!;
    const rows = !latest.done && latest.tasks?.length
      ? formatTaskRows(latest.tasks, Math.max(1, width - 4), false).map((r) => `    ${r}`)
      : [];
    return [segmentsToString(header), this.latestRow(latest, width), ...rows];
  }

  private latestRow(call: SegmentCall, width: number): string {
    const lead: Segment[] = [{ text: "└", style: { color: "muted" } }, " "];
    // Commands carry their own "$ " prefix; other tools lead with their short name.
    const name = SHORT_TOOL_NAMES[call.name] ?? call.name;
    if (call.kind !== "execute") lead.push({ text: name, style: { bold: true, color: "toolTitle" } }, " ");
    const status: Segment[] = !call.done
      ? ["  ", { text: "…", style: { color: "muted" } }]
      : [
          "  ",
          { text: call.failed ? "✗" : "✓", style: { color: call.failed ? "error" : "success" } },
          ...(call.summary ? [" ", { text: call.summary, style: { color: "muted" } }] as Segment[] : []),
        ];
    const detail = truncateMiddle(call.detail, Math.max(8, width - textLen(lead) - textLen(status)));
    return segmentsToString([...lead, { text: detail, style: { color: "muted" } }, ...status]);
  }
}
