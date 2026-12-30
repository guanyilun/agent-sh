// A subagent's hold on its concurrency slots (the run's semaphore and the global lock), given back while its tools run
// long.  A slot limits how many agents talk to a model at once; an agent waiting on a slow tool (a proof check, a
// build, a numerical run) makes no model calls, so after `releaseAfterMs` of tool time it releases its slots for other
// agents and takes them again, ahead of agents not yet started, before its next model call.

export interface LeaseSlots {
  /** Takes the run's slot; `front`: ahead of the queued callers. */
  acquireRun(front: boolean): Promise<void>;
  releaseRun(): void;
  /** Takes the global slot, if one applies; resolves to its release. */
  acquireGlobal(): Promise<(() => void) | undefined>;
}

export class SlotLease {
  private held = false;
  private global: (() => void) | undefined;
  private active = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private regain: Promise<void> | undefined;
  /** Tool calls during which the slots were given back (for the run's record). */
  released = 0;

  constructor(private slots: LeaseSlots, private releaseAfterMs: number, private signal?: AbortSignal,
              private onChange?: (held: boolean) => void) {}

  /** The first acquisition, before the agent starts. */
  async take(priority: boolean): Promise<void> {
    await this.slots.acquireRun(priority);
    this.held = true;
    try {
      this.global = await this.slots.acquireGlobal();
    } catch (err) {
      this.dropRun();
      throw err;
    }
  }

  /** Wraps one tool call: past the threshold the slots go back; they are taken again before the call returns. */
  async during<T>(run: () => Promise<T>): Promise<T> {
    this.active++;
    if (this.active === 1 && this.releaseAfterMs > 0 && this.held) {
      this.timer = setTimeout(() => this.giveBack(), this.releaseAfterMs);
    }
    try {
      return await run();
    } finally {
      this.active--;
      if (this.active === 0) {
        if (this.timer) clearTimeout(this.timer);
        this.timer = undefined;
        if (!this.held) await this.takeBack();
      }
    }
  }

  /** At the end of the agent: whatever is held goes back. */
  close(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.global?.();
    this.global = undefined;
    this.dropRun();
  }

  private giveBack(): void {
    this.timer = undefined;
    if (!this.held || this.active === 0) return;
    this.released++;
    this.global?.();
    this.global = undefined;
    this.dropRun();
    this.onChange?.(false);
  }

  /** Takes the slots again; a cancelled agent stops waiting (a slot that arrives later is handed straight back). */
  private takeBack(): Promise<void> {
    this.regain ??= (async () => {
      if (this.signal?.aborted) return;
      const run = this.slots.acquireRun(true);
      if (!(await this.untilCancelled(run))) {
        void run.then(() => this.slots.releaseRun());
        return;
      }
      this.held = true;
      const global = this.slots.acquireGlobal();
      const got = await this.untilCancelled(global);
      if (!got) {
        void global.then((r) => r?.(), () => undefined);
        return;
      }
      this.global = await global;
      this.onChange?.(true);
    })().finally(() => { this.regain = undefined; });
    return this.regain;
  }

  /** True when `p` settles first, false when the agent is cancelled first. */
  private untilCancelled(p: Promise<unknown>): Promise<boolean> {
    const signal = this.signal;
    if (!signal) return p.then(() => true);
    if (signal.aborted) return Promise.resolve(false);
    return new Promise<boolean>((resolve, reject) => {
      const onAbort = () => resolve(false);
      signal.addEventListener("abort", onAbort, { once: true });
      p.then(() => { signal.removeEventListener("abort", onAbort); resolve(true); },
             (err) => { signal.removeEventListener("abort", onAbort); if (signal.aborted) resolve(false); else reject(err); });
    });
  }

  private dropRun(): void {
    if (!this.held) return;
    this.held = false;
    this.slots.releaseRun();
  }
}
