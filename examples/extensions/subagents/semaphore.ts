export class Semaphore {
  private waiting: (() => void)[] = [];
  constructor(private free: number) {}

  /** `front`: wait ahead of the callers already waiting (a call continuing work that already held a slot). */
  acquire(front = false): Promise<void> {
    if (this.free > 0) { this.free--; return Promise.resolve(); }
    return new Promise(resolve => { if (front) this.waiting.unshift(resolve); else this.waiting.push(resolve); });
  }

  release(): void {
    const next = this.waiting.shift();
    if (next) next(); else this.free++;
  }
}
