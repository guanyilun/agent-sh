/** Live state of each subagent for frontends: one agent:task-update snapshot per change, and recent transcripts. */
import type { EventBus } from "agent-sh/event-bus";
import type { TaskMessage, TaskSnapshot } from "agent-sh/agent";

/** Where a run's subagents show: the tool call that started them, and whether it has already returned. */
export interface TaskOwner { toolCallId?: string; background?: boolean }

export interface TaskReporter {
  running(): void;
  activity(text: string): void;
  tokens(n: number): void;
  message(m: TaskMessage): void;
  finish(status: TaskSnapshot["status"], activity?: string): void;
}

/** What the user can do to a running task from a frontend (agent:task-cancel, agent:task-steer). */
export interface TaskControls {
  cancel(): void;
  steer(text: string): void;
}

/** Transcripts kept, oldest dropped first. */
const KEEP_TASKS = 40;
/** Messages kept per transcript: the task, then the latest. */
const KEEP_MESSAGES = 300;
/** A message's text beyond this is cut; the full run is in the workflow log or the subagent's resumable history. */
const MESSAGE_CHARS = 8_000;

const clip = (s: string) => s.length > MESSAGE_CHARS ? `${s.slice(0, MESSAGE_CHARS)}\n[… ${s.length - MESSAGE_CHARS} more characters]` : s;

export class TaskStore {
  private nextId = 1;
  private transcripts = new Map<string, TaskMessage[]>();
  private controls = new Map<string, TaskControls>();

  constructor(private readonly bus: EventBus) {}

  transcript(id: string): TaskMessage[] | undefined {
    return this.transcripts.get(id);
  }

  /** False when the task isn't running (or never was). */
  cancel(id: string): boolean {
    const c = this.controls.get(id);
    c?.cancel();
    return !!c;
  }

  steer(id: string, text: string): boolean {
    const c = this.controls.get(id);
    if (!c || !text.trim()) return false;
    c.steer(text.trim());
    return true;
  }

  open(owner: TaskOwner | undefined, label: string, model: string | undefined, controls?: TaskControls): TaskReporter {
    const snap: TaskSnapshot = {
      id: `t${this.nextId++}`, label, status: "queued", tokens: 0, startedAt: Date.now(),
      ...(model && { model }),
      ...(owner?.toolCallId && { toolCallId: owner.toolCallId }),
      ...(owner?.background && { background: true }),
    };
    const messages: TaskMessage[] = [];
    this.transcripts.set(snap.id, messages);
    for (const old of this.transcripts.keys()) {
      if (this.transcripts.size <= KEEP_TASKS) break;
      this.transcripts.delete(old);
    }
    const allControls = this.controls;
    if (controls) allControls.set(snap.id, controls);
    const emit = () => this.bus.emit("agent:task-update", { ...snap });
    const live = () => snap.status === "queued" || snap.status === "running";
    emit();
    return {
      running() { if (snap.status === "queued") { snap.status = "running"; snap.startedAt = Date.now(); emit(); } },
      activity(text) { if (live()) { snap.activity = text; emit(); } },
      tokens(n) { if (live()) { snap.tokens += n; emit(); } },
      message(m) {
        messages.push({ ...m, content: clip(m.content ?? "") });
        if (messages.length > KEEP_MESSAGES) messages.splice(1, messages.length - KEEP_MESSAGES);
      },
      finish(status, activity) {
        if (!live()) return;
        snap.status = status;
        snap.activity = activity;
        snap.endedAt = Date.now();
        allControls.delete(snap.id);
        emit();
      },
    };
  }
}
