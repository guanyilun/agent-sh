// Global concurrency: a provider's (or model's) concurrency limit shared by every workflow process of this user, so
// several runs cannot together exceed an endpoint's capacity (each run's config.concurrency only limits itself).  A
// slot is a lock file `<dir>/<key>/<n>.lock` created exclusively; its holder
// refreshes its time every HEARTBEAT_MS, and a lock not refreshed for STALE_MS is taken over (a killed process, or
// one on another node sharing the home directory, whose pid cannot be checked from here).
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export const HEARTBEAT_MS = 60_000;
export const STALE_MS = 5 * 60_000;
const POLL_MS = 2_000;

export type Release = () => void;

export class GlobalSlots {
  constructor(private dir: string, private limits: Record<string, number>, private pollMs = POLL_MS,
              private staleMs = STALE_MS, private heartbeatMs = HEARTBEAT_MS) {}

  /** Whether this process can create slot files: '' when it can (or nothing is configured), else the problem.  A
   *  sandboxed run can write only its own roots and the agent-sh home, so a directory elsewhere fails here, at launch,
   *  instead of failing every capped call mid-run. */
  writableProblem(): string {
    if (!Object.values(this.limits).some(n => typeof n === "number" && n >= 1)) return "";
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      const probe = path.join(this.dir, `.probe-${process.pid}`);
      fs.writeFileSync(probe, "");
      fs.rmSync(probe, { force: true });
      return "";
    } catch (err) {
      return `globalConcurrency: cannot write slot files in ${this.dir} (${(err as Error).message}); `
        + "inside a sandbox only the run's write roots and the agent-sh home are writable: leave globalConcurrencyDir "
        + "unset (its default is <agent-sh home>/global-slots) or point it at a writable directory.";
    }
  }

  /** The configured key that applies to a call: provider:model, then provider, then model. */
  keyFor(provider: string | undefined, model: string | undefined): string | undefined {
    return [provider && model && `${provider}:${model}`, provider, model]
      .find((k): k is string => !!k && k !== "default" && typeof this.limits[k] === "number" && this.limits[k]! >= 1);
  }

  /** Waits for a free slot of `key`; resolves to its release function.  Rejects when `signal` aborts. */
  async acquire(key: string, signal?: AbortSignal): Promise<Release> {
    const folder = path.join(this.dir, key.replace(/[^A-Za-z0-9_.:-]+/g, "_"));
    fs.mkdirSync(folder, { recursive: true });
    const limit = Math.max(1, this.limits[key] ?? 1);
    for (;;) {
      if (signal?.aborted) throw new Error("cancelled");
      for (let n = 0; n < limit; n++) {
        const file = path.join(folder, `${n}.lock`);
        if (this.tryTake(file)) return this.holder(file);
      }
      await new Promise(resolve => setTimeout(resolve, this.pollMs));
    }
  }

  private tryTake(file: string): boolean {
    try {
      fs.writeFileSync(file, `${os.hostname()} ${process.pid} ${new Date().toISOString()}\n`, { flag: "wx" });
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
    if (!this.stale(file)) return false;
    try { fs.unlinkSync(file); } catch { /* another process took it over first */ }
    return false;   // retried on the next pass; whoever creates it first holds it
  }

  private stale(file: string): boolean {
    try {
      const [host, pid] = fs.readFileSync(file, "utf8").split(/\s+/);
      if (host === os.hostname() && pid && !alive(Number(pid))) return true;
      return Date.now() - fs.statSync(file).mtimeMs > this.staleMs;
    } catch {
      return false;   // vanished or unreadable: try again next pass
    }
  }

  private holder(file: string): Release {
    const beat = setInterval(() => {
      const now = new Date();
      try { fs.utimesSync(file, now, now); } catch { /* removed as stale: the slot is lost, the call goes on */ }
    }, this.heartbeatMs);
    beat.unref?.();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      clearInterval(beat);
      try {
        const [host, pid] = fs.readFileSync(file, "utf8").split(/\s+/);
        if (host === os.hostname() && pid === String(process.pid)) fs.unlinkSync(file);
      } catch { /* already gone */ }
    };
  }
}

function alive(pid: number): boolean {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (err) { return (err as NodeJS.ErrnoException).code === "EPERM"; }
}
