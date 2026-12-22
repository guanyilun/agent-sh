/** Live state of each subagent for frontends: one agent:task-update snapshot per change. */
import type { EventBus } from "agent-sh/event-bus";
import type { TaskSnapshot } from "agent-sh/agent";

/** Where a run's subagents show: the tool call that started them, and whether it has already returned. */
export interface TaskOwner { toolCallId?: string; background?: boolean }

export interface TaskReporter {
  running(): void;
  activity(text: string): void;
  tokens(n: number): void;
  finish(status: TaskSnapshot["status"], activity?: string): void;
}

let nextId = 1;

export function openTask(bus: EventBus, owner: TaskOwner | undefined, label: string, model: string | undefined): TaskReporter {
  const snap: TaskSnapshot = {
    id: `t${nextId++}`, label, status: "queued", tokens: 0, startedAt: Date.now(),
    ...(model && { model }),
    ...(owner?.toolCallId && { toolCallId: owner.toolCallId }),
    ...(owner?.background && { background: true }),
  };
  const emit = () => bus.emit("agent:task-update", { ...snap });
  const live = () => snap.status === "queued" || snap.status === "running";
  emit();
  return {
    running() { if (snap.status === "queued") { snap.status = "running"; snap.startedAt = Date.now(); emit(); } },
    activity(text) { if (live()) { snap.activity = text; emit(); } },
    tokens(n) { if (live()) { snap.tokens += n; emit(); } },
    finish(status, activity) {
      if (!live()) return;
      snap.status = status;
      snap.activity = activity;
      snap.endedAt = Date.now();
      emit();
    },
  };
}
