import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { normalizeSchema, parseJsonReply, validate } from "./schema.js";
import { conversationHistory, transcriptMessages, type JournalEntry, type RunDir } from "./runs.js";
import type { JsonSchema, RunOptions, RunSpec, WorkflowApi } from "./workflow-types.js";
import { ArgsError, helpText, parseArgs, tokenize, type ArgsSpec } from "./args.js";
import { isPython, pythonModule, type ScriptHost } from "./python.js";
import { startControl, type LiveAgent } from "./control.js";

const EXTS = [".ts", ".mts", ".js", ".mjs", ".py"];

export type WorkflowScope = "bundled" | "extension" | "user" | "project";

export interface WorkflowRegistration {
  name: string;
  file: string;
  description?: string;
}

export interface WorkflowDef {
  name: string;
  description: string;
  file: string;
  scope: WorkflowScope;
}

export function discoverWorkflows(dirs: { dir: string; scope: WorkflowScope }[]): Map<string, WorkflowDef> {
  const found = new Map<string, WorkflowDef>();
  for (const { dir, scope } of dirs) {
    let entries: string[];
    try { entries = fs.readdirSync(dir); } catch { continue; }
    for (const entry of entries.sort()) {
      const ext = path.extname(entry);
      if (!EXTS.includes(ext) || entry.endsWith(".d.ts") || entry.startsWith(".")) continue;
      const file = path.join(dir, entry);
      let source = "";
      try { source = fs.readFileSync(file, "utf8"); } catch { continue; }
      found.set(path.basename(entry, ext), { name: path.basename(entry, ext), description: staticDescription(source), file, scope });
    }
  }
  return found;
}

export function describeFile(file: string): string {
  try { return staticDescription(fs.readFileSync(file, "utf8")); } catch { return ""; }
}

// Read without importing: listing must never run an untrusted file.
function staticDescription(source: string): string {
  const m = source.match(/(?:export\s+const\s+|^)description\s*=\s*(["'`])([\s\S]*?)\1/m);
  return m ? m[2]!.replace(/\s+/g, " ").trim() : "";
}

export function hashFile(file: string): string {
  return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

/** Project workflows run only after the user trusts that exact file content. */
export class TrustStore {
  constructor(private readonly file: string) {}

  isTrusted(def: WorkflowDef): boolean {
    if (def.scope !== "project") return true;
    return this.read()[def.file] === hashFile(def.file);
  }

  trust(def: WorkflowDef): void {
    const entries = this.read();
    entries[def.file] = hashFile(def.file);
    fs.writeFileSync(this.file, JSON.stringify(entries, null, 2));
  }

  private read(): Record<string, string> {
    try { return JSON.parse(fs.readFileSync(this.file, "utf8")); } catch { return {}; }
  }
}

export interface TaskControl {
  signal: AbortSignal;
  progress(line: string): void;
  onUsage(totalTokens: number, cachedTokens?: number, detail?: Record<string, unknown>): void;
  onMessage(message: Record<string, unknown>): void;
  /** Once it has a concurrency slot. */
  onStart?(): void;
  /** agent() turns: the conversation so far in, the updated one out. */
  history?: unknown[];
  onHistory?(messages: unknown[]): void;
  /** agent() turns: what the workflow has queued for the running agent since it last asked. */
  steer?(): string[];
  /** Queue a steer from outside the program (the user, from a frontend); delivered through steer() and logged. */
  inject?(text: string): void;
}

export interface TaskResult {
  text: string;
  value?: unknown;
  /** Set when the agent was stopped before finishing: its step limit or its token budget. */
  degraded?: "iterations" | "budget";
}

export interface WorkflowDeps {
  runTask(spec: RunSpec, ctl: TaskControl): Promise<TaskResult>;
  /** Extraction to the schema when the agent answers in text instead of submitting. */
  complete(messages: { role: string; content: string }[]): Promise<string>;
  maxRuns: number;
}

export interface WorkflowRunOpts {
  run: RunDir;
  replay?: JournalEntry[];
  budgetTokens?: number;
  /** Stop starting runs once this many uncached tokens (spent - cached) are used. */
  budgetUncached?: number;
  module?: Record<string, unknown>;
  quietMs?: number;
  /** Interpreter for .py workflows. */
  python?: string;
  /** A folder the overseer writes steers into: `<label>.steer.md` is handed to the running agent of that label once,
   *  between its tool rounds, then renamed `<label>.steer.sent_<HHMMSS>.md` (polled at start and every 15 s). */
  steerDir?: string;
  /** The run's control socket (control.ts): status and steer by label, answered at once. */
  controlPath?: string;
}

const STEER_POLL_MS = 15_000;

/** Ends the whole workflow; all() rethrows it instead of returning null. */
export class WorkflowStop extends Error {}
/** A run that asked for a shape stopped at its step limit or token budget before submitting: no answer, only partial
 *  text.  Before 2026-11-27 the partial text was extracted into the shape and looked like an answer (25 of 493 runs had
 *  such a stop; one replaced a report that had passed its check). */
export class RunCut extends Error {
  constructor(readonly reason: "iterations" | "budget", readonly partial: string) {
    super(`cut: the agent stopped at its ${reason === "iterations" ? "step limit" : "token budget"} before submitting its answer; `
      + `nothing was extracted.  An agent() conversation keeps the turn's steps: ask again to continue it`);
  }
}
/** A race() item stopped because another one won. */
class Cancelled extends Error {}
const stops = (err: unknown) => err instanceof WorkflowStop || err instanceof Cancelled;
export { ArgsError, helpText } from "./args.js";

export async function runWorkflow(
  def: WorkflowDef,
  args: string | string[],
  deps: WorkflowDeps,
  signal: AbortSignal,
  progress: (line: string) => void,
  opts: WorkflowRunOpts,
): Promise<unknown> {
  const { run: record } = opts;
  const counts = { queued: 0, working: 0, done: 0 };
  const started = Date.now();
  let lastLine = started;
  const say = progress;
  progress = (line) => { lastLine = Date.now(); say(line); };
  const quiet = opts.quietMs && setInterval(() => {
    if (Date.now() - lastLine < opts.quietMs! || !counts.queued && !counts.working) return;
    progress(`· ${counts.working} working, ${counts.queued} queued, ${counts.done} finished; ${Math.round((Date.now() - started) / 60_000)} min, ${record.record.tokens} tokens${record.record.cached ? ` (${record.record.cached} cached)` : ""}`);
  }, Math.min(opts.quietMs, 10_000));
  if (quiet) quiet.unref();
  let mod: Record<string, unknown> | undefined = opts.module;
  let closeControl: (() => void) | undefined;
  try {
    mod ??= isPython(def.file) ? await pythonModule(def.file, opts.python) : await importFresh(def);
    const fn = (mod.default ?? mod.run) as ((api: WorkflowApi, host: ScriptHost) => unknown) | undefined;
    if (typeof fn !== "function") throw new Error(`${def.file} must export a default function`);
    const apiArgs = workflowArgs(def, mod, args);

    // Calls are identified by position (each map/pipeline item numbers its own); old journals replay by call order.
    const entries = opts.replay ?? [];
    const legacy = entries.length > 0 && entries.every(e => e.id === undefined);
    const replay = new Map(entries.map(e => [legacy ? String(e.seq) : e.id, e]));
    const scopes = new AsyncLocalStorage<Scope>();
    const root: Scope = { path: "", next: 0, diverged: false, signal };
    const scope = () => scopes.getStore() ?? root;
    const inItem = <R>(k: number, i: number, fn: () => R, cancel?: AbortSignal): R => {
      const parent = scope();
      return scopes.run({
        path: `${parent.path}${k}.${i}/`, next: 0, diverged: false, parent,
        signal: cancel ? AbortSignal.any([parent.signal, cancel]) : parent.signal,
      }, fn);
    };
    let reused = 0;
    let runs = 0;
    const live = new Map<number, LiveAgent>();
    const total = opts.budgetTokens && opts.budgetTokens > 0 ? opts.budgetTokens : null;
    const spent = () => record.record.tokens;
    const budget = { total, spent, cached: () => record.record.cached ?? 0, remaining: () => (total === null ? Infinity : Math.max(0, total - spent())) };

    // seq is taken synchronously on call, so the same script calls run() in the same order on replay.
    const run = async (a: RunSpec | string | null, task?: string, options?: RunOptions): Promise<any> => {
      const at = scope();
      return exec(toSpec(a, task, options), ++runs, at, `${at.path}${++at.next}`);
    };

    const exec = async (spec: RunSpec, seq: number, at: Scope, id: string, chat?: Chat, cancel?: AbortSignal): Promise<any> => {
      const stopped = cancel ? AbortSignal.any([at.signal, cancel]) : at.signal;
      if (!spec.task) throw new Error("run() needs a task");
      if (seq > deps.maxRuns) throw new WorkflowStop(`workflow exceeded ${deps.maxRuns} subagent runs (subagents.maxRunsPerWorkflow)`);
      if (spec.system && spec.agent) throw new Error(`run(): "system" is for ad-hoc runs; ${spec.agent} has its own prompt`);
      const label = `[${seq} ${spec.label ?? spec.agent ?? "ad-hoc"}]`;
      // historyFrom: the conversation starts from an earlier run's, once, before anything else reads it.
      if (chat && spec.historyFrom && !chat.seeded) {
        chat.seeded = true;
        const earlier = conversationHistory(path.dirname(record.dir), String(spec.historyFrom.run), String(spec.historyFrom.conversation));
        if (!earlier.length) throw new Error(`historyFrom: no conversation ${spec.historyFrom.conversation} in run ${spec.historyFrom.run}`);
        chat.history = earlier;
        progress(`${label} continues conversation ${spec.historyFrom.conversation} of run ${spec.historyFrom.run} (${earlier.length} messages)`);
      }
      // A turn's key covers the turns before it.
      const key = chat ? createHash("sha256").update(chat.key + specKey(spec)).digest("hex").slice(0, 16) : specKey(spec);

      const cached = isDiverged(at) ? undefined : replay.get(legacy ? String(seq) : id);
      if (cached && cached.key === key) {
        reused++;
        record.append({ ...cached, seq, id });
        if (chat) { chat.key = key; chat.history.push(...cached.added ?? []); }
        progress(`${label} reused from ${record.record.resumedFrom}`);
        return cached.output;
      }
      if (cached) {
        // Later calls in this branch may depend on this one, so they run live too.
        (legacy ? root : at).diverged = true;
        progress(`· replay stopped at run ${seq}: its inputs changed; ${reused} run(s) reused`);
      }

      if (signal.aborted) throw new WorkflowStop("cancelled");
      if (stopped.aborted) throw new Cancelled("cancelled");
      if (budget.remaining() <= 0) throw new WorkflowStop(`token budget of ${total} exhausted`);
      if (opts.budgetUncached && spent() - budget.cached() >= opts.budgetUncached)
        throw new WorkflowStop(`uncached-token budget of ${opts.budgetUncached} exhausted`);

      const write = record.transcript(seq);
      // Steers: the program's own (agent.steer) and, with steerDir, the overseer's files; both delivered once.
      const queue = chat ? chat.steer : [] as string[];
      const delivered = chat ? (chat.delivered ??= []) : [] as string[];
      const steerFile = opts.steerDir && spec.label && !/[\\/]/.test(spec.label) ? path.join(opts.steerDir, `${spec.label}.steer.md`) : undefined;
      const pollSteer = () => {
        if (!steerFile) return;
        try {
          const text = fs.readFileSync(steerFile, "utf8").trim();
          if (!text) return;
          const stamp = new Date().toTimeString().slice(0, 8).replace(/:/g, "");
          fs.renameSync(steerFile, steerFile.replace(/\.md$/, `.sent_${stamp}.md`));
          queue.push(text);
          write({ type: "steer_file", file: steerFile });
          progress(`${label} steer queued from ${path.basename(steerFile)}`);
        } catch { /* no file yet */ }
      };
      pollSteer();
      const steerTimer = steerFile ? setInterval(pollSteer, STEER_POLL_MS) : undefined;
      steerTimer?.unref?.();
      const liveAgent: LiveAgent = {
        seq, label: spec.label ?? spec.agent ?? "ad-hoc", state: "queued", since: Date.now(), tokens: () => tokens,
        steer: (text) => { queue.push(text); write({ type: "steer_control", text }); },
      };
      live.set(seq, liveAgent);
      // Who this is, for reading the run afterwards: the label and the model as asked (each "request" line carries the
      // model and provider that answered), the call's position, and the conversation it continues.
      write({ type: "start", agent: spec.agent, task: spec.task, schema: spec.schema, label: spec.label, role: spec.role, model: spec.model,
              provider: spec.provider, thinking: spec.thinking, id, ...(chat && { conversation: id.replace(/:\d+$/, "") }),
              ...(spec.historyFrom && { historyFrom: spec.historyFrom }) });
      let tokens = 0;
      let state: "queued" | "working" = "queued";
      let history: unknown[] | undefined;
      counts.queued++;
      try {
        const result = await deps.runTask(spec, {
          signal: stopped,
          ...(chat && { history: chat.history, onHistory: (m: unknown[]) => { history = m; } }),
          // Steering: handed over between tool rounds, and logged when it is (the delivery is then on record).
          steer: () => { const texts = queue.splice(0); for (const text of texts) { write({ type: "steer", text }); delivered.push(text); } return texts; },
          onStart: () => {
            if (state === "working") return;
            state = "working"; counts.queued--; counts.working++; liveAgent.state = "working";
            write({ type: "running" });
            progress(`${label} started`);
          },
          progress: (line) => progress(`${label} ${line}`),
          inject: (text) => liveAgent.steer(text),
          onUsage: (t, cached = 0, detail) => {
            tokens += t; record.record.tokens += t; if (cached) record.record.cached = (record.record.cached ?? 0) + cached;
            // One line per model response: tokens, cache hits, finish_reason and timing (diagnoses stalls and empty replies).
            if (detail) write({ type: "request", ...detail });
            if (chat && detail && typeof detail.prompt_tokens === "number") {
              chat.prompt = detail.prompt_tokens; chat.cached = typeof detail.cached_tokens === "number" ? detail.cached_tokens : 0;
            }
          },
          onMessage: (m) => write({ type: "message", ...m }),
        });
        // An aborted subagent returns its partial text; that's a stop, not a result.
        if (signal.aborted) throw new WorkflowStop("cancelled");
        if (stopped.aborted) throw new Cancelled("cancelled");
        if (spec.schema && result.value === undefined && result.degraded && spec.onCut !== "extract")
          throw new RunCut(result.degraded, result.text);
        const output = !spec.schema ? result.text
          : result.value !== undefined ? result.value
          : await extract(result.text, normalizeSchema(spec.schema), deps.complete);
        const added = chat && history ? history.slice(chat.history.length) : undefined;
        record.append({ seq, id, key, agent: spec.agent, output, tokens, ...(added && { added }) });
        if (chat) { chat.key = key; if (history) chat.history = history; }
        write({ type: "end", ok: true, tokens });
        return output;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        write({ type: "end", ok: false, error: message, tokens });
        const lost = stopped.aborted && !signal.aborted;
        // A turn that failed part-way (an outage past the retries, a reply that never fitted) leaves its steps in the
        // conversation, so the next ask() continues from them instead of from the turn's start.
        if (chat && !stopped.aborted && tokens > 0) {
          try {
            const done = transcriptMessages([path.join(record.dir, "agents", `${seq}.jsonl`)]);
            if (done.length > 1) { chat.history = [...chat.history, ...done]; progress(`${label} keeps ${done.length} messages of the failed turn`); }
          } catch { /* the turn's start is still a valid place to continue from */ }
        }
        progress(lost ? `${label} cancelled` : `${label} failed: ${message}`);
        throw signal.aborted ? new WorkflowStop("cancelled") : lost ? new Cancelled("cancelled") : err;
      } finally {
        live.delete(seq);
        if (steerTimer) clearInterval(steerTimer);
        if (!chat && queue.length) { write({ type: "steer_undelivered", texts: queue }); progress(`${label} ended before ${queue.length} steer(s) could be delivered`); }
        counts[state]--;
        counts.done++;
      }
    };

    // A script's own work, saved and replayed like a run's answer.
    const checkpointResult = (at: Scope, id: string, key: string, name: string): { value: unknown } | undefined => {
      const cached = legacy || isDiverged(at) ? undefined : replay.get(id);
      if (cached && cached.key === key) {
        reused++;
        record.append({ ...cached, seq: runs });
        progress(`[checkpoint ${name}] reused from ${record.record.resumedFrom}`);
        return { value: cached.output };
      }
      if (cached) at.diverged = true;
      return undefined;
    };
    const checkpointRecord = (id: string, key: string, value: unknown) => record.append({ seq: runs, id, key, output: value, tokens: 0 });

    const api: WorkflowApi = {
      run: run as WorkflowApi["run"],
      checkpoint: async (name, fn) => {
        const at = scope();
        const id = `${at.path}${++at.next}`;
        const done = checkpointResult(at, id, `checkpoint:${name}`, name);
        if (done) return done.value as never;
        // Its own scope: what fn does must not shift the numbering of the calls after it.
        const value = await scopes.run({ path: `${id}/`, next: 0, diverged: false, parent: at, signal: at.signal }, fn);
        const data = JSON.parse(JSON.stringify(value ?? null));
        checkpointRecord(id, `checkpoint:${name}`, data);
        return data;
      },
      agent: (name, base) => {
        const at = scope();
        const sid = `${at.path}${++at.next}`;
        const chat: Chat = { key: "", history: [], steer: [] };
        let turns = 0;
        let last: Promise<unknown> = Promise.resolve();
        return {
          // Numbered on call; run after the turn before it.
          ask: (task, options) => {
            const merged = { ...base, ...options };
            if (options?.model !== undefined && options.provider === undefined) delete merged.provider;   // as in Python
            const spec = toSpec(name, task, merged);
            const seq = ++runs;
            const here = scope();
            const id = `${sid}:${++turns}`;
            const turn = last.then(() => exec(spec, seq, here, id, chat));
            last = turn.catch(() => {});
            return turn;
          },
          steer: (text) => { chat.steer.push(String(text)); },
          id: sid,
        };
      },
      race: async (items, fn, accept) => {
        const at = scope();
        const k = ++at.next;
        const id = `${at.path}${k}`;
        const key = `race:${items.length}`;
        const attempt = (i: number, cancel?: AbortSignal) => inItem(k, i, async () => {
          const value = await fn(items[i]!, i);
          return { value, ok: !accept || !!(await accept(value, items[i]!, i)) };
        }, cancel);
        const failed = (i: number, err: unknown) => {
          if (err instanceof WorkflowStop) throw err;
          if (!(err instanceof Cancelled)) progress(`· race item ${i + 1} failed: ${err instanceof Error ? err.message : String(err)}`);
        };

        // On resume only the recorded winner runs; if it no longer passes, the others race.
        const cached = isDiverged(at) ? undefined : replay.get(id);
        let tried: number | undefined;
        if (cached?.winner !== undefined && cached.key === key) {
          tried = cached.winner;
          try {
            const r = await attempt(tried);
            if (r.ok) { record.append({ ...cached, seq: runs }); return { value: r.value, index: tried }; }
          } catch (err) { failed(tried, err); }
        }

        const cancels = items.map(() => new AbortController());
        let won: { value: any; index: number } | null = null;
        await Promise.all(items.map(async (_, i) => {
          if (i === tried) return;
          try {
            const r = await attempt(i, cancels[i]!.signal);
            if (!r.ok || won) return;
            won = { value: r.value, index: i };
            cancels.forEach((c, j) => { if (j !== i) c.abort(); });
          } catch (err) { failed(i, err); }
        }));
        if (won) record.append({ seq: runs, id, key, winner: (won as { index: number }).index, output: null, tokens: 0 });
        return won;
      },
      all: (specs) => Promise.all(specs.map(s => run(s).catch((err) => {
        if (stops(err)) throw err;
        return null;
      }))),
      map: (items, fn) => {
        const k = ++scope().next;
        return Promise.all(items.map((item, i) => inItem(k, i, async () => {
          try {
            return await fn(item, i);
          } catch (err) {
            if (stops(err)) throw err;
            progress(`· map item ${i + 1} failed: ${err instanceof Error ? err.message : String(err)}`);
            return null;
          }
        })));
      },
      pipeline: (items: unknown[], ...stages: ((prev: any, item: any, index: number) => unknown)[]) => {
        const k = ++scope().next;
        return Promise.all(items.map((item, i) => inItem(k, i, async () => {
          let value: unknown = item;
          for (const [n, stage] of stages.entries()) {
            try {
              value = await stage(value, item, i);
            } catch (err) {
              if (stops(err)) throw err;
              progress(`· pipeline item ${i + 1} failed at stage ${n + 1}: ${err instanceof Error ? err.message : String(err)}`);
              return null;
            }
          }
          return value;
        })));
      },
      args: apiArgs,
      runId: record.id,
      log: (message) => progress(`· ${message}`),
      event: (kind, data) => record.event(String(kind), data),
      signal,
      budget,
    };
    // For scripts in another process, which number their own calls and scopes.
    const held = new Map<string, Scope>();
    const scopeAt = (p: string): Scope => {
      if (!p) return root;
      let s = held.get(p);
      if (!s) {
        const parent = scopeAt(p.replace(/[^/]+\/$/, ""));
        s = { path: p, next: 0, diverged: false, parent, signal: parent.signal };
        held.set(p, s);
      }
      return s;
    };
    const chats = new Map<string, Chat>();
    const stopping = new Set<Promise<unknown>>();
    const host: ScriptHost = {
      run: (spec, id, at, session) => {
        if (session && !chats.has(session)) chats.set(session, { key: "", history: [], steer: [] });
        const stop = new AbortController();
        const done = exec(toSpec(spec), ++runs, scopeAt(at), id, session ? chats.get(session) : undefined, stop.signal);
        const abort = () => {
          stop.abort();
          const settled = done.catch(() => {}).finally(() => stopping.delete(settled));
          stopping.add(settled);
        };
        return { done, abort };
      },
      quiet: async () => { await Promise.all(stopping); },
      steer: (session, text) => {
        if (!chats.has(session)) chats.set(session, { key: "", history: [], steer: [] });
        chats.get(session)!.steer.push(String(text));
      },
      runId: record.id,
      chatSize: (session) => ({ prompt: chats.get(session)?.prompt ?? 0, cached: chats.get(session)?.cached ?? 0 }),
      chatSteers: (session) => [...(chats.get(session)?.delivered ?? [])],
      raceWinner: (id, key, at) => {
        const cached = isDiverged(scopeAt(at)) ? undefined : replay.get(id);
        return cached?.key === key ? cached.winner : undefined;
      },
      raceRecord: (id, key, winner) => record.append({ seq: runs, id, key, winner, output: null, tokens: 0 }),
      checkpointResult: (id, key, at, name) => checkpointResult(scopeAt(at), id, key, name),
      checkpointRecord,
      kind: (err) => err instanceof WorkflowStop ? "stop" : err instanceof Cancelled ? "cancelled" : err instanceof RunCut ? "cut" : "error",
      stop: (message) => new WorkflowStop(message),
    };

    closeControl = opts.controlPath ? startControl(opts.controlPath, {
      runId: record.id, agents: () => [...live.values()], log: progress,
      totals: () => ({ tokens: record.record.tokens, cached: record.record.cached ?? 0 }),
    }) : undefined;
    if (opts.controlPath) progress(`· control socket: ${opts.controlPath}`);
    const result = await fn(api, host);
    record.finish("done");
    return result;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    record.finish(signal.aborted ? "cancelled" : "failed", message);
    throw err;
  } finally {
    closeControl?.();
    if (quiet) clearInterval(quiet);
    (mod?.dispose as (() => void) | undefined)?.();
  }
}

// Fresh hidden .mts/.mjs copy per load: loaders cache by path, and tsx loads untyped .ts/.js as CommonJS.
async function importFresh(def: WorkflowDef): Promise<Record<string, unknown>> {
  const source = fs.readFileSync(def.file);
  const hash = createHash("sha256").update(source).digest("hex");
  const ext = /\.m?ts$/.test(def.file) ? ".mts" : ".mjs";
  const copy = path.join(path.dirname(def.file), `.${def.name}.${hash.slice(0, 12)}.${randomBytes(3).toString("hex")}${ext}`);
  try {
    fs.writeFileSync(copy, source);
  } catch {
    return import(`${pathToFileURL(def.file).href}?v=${hash}`);
  }
  try {
    return await import(pathToFileURL(copy).href);
  } finally {
    fs.rmSync(copy, { force: true });
  }
}

export function workflowArgs(def: WorkflowDef, mod: Record<string, unknown>, args: string | string[]): any {
  const spec = mod.args as ArgsSpec | undefined;
  if (!spec || typeof spec !== "object") return Array.isArray(args) ? args.join(" ") : args;
  try {
    return parseArgs(spec, Array.isArray(args) ? args : tokenize(args));
  } catch (err) {
    if (!(err instanceof ArgsError)) throw err;
    throw new ArgsError(`${err.message}\n\n${helpText(path.basename(def.file), spec, mod.description as string | undefined)}`);
  }
}

function toSpec(a: RunSpec | string | null, task?: string, options?: RunOptions): RunSpec {
  const spec: RunSpec = typeof a === "string" || a === null || a === undefined
    ? { ...options, agent: a ?? undefined, task: task ?? "" }
    : { ...a };
  if (spec.returns !== undefined && spec.schema === undefined) spec.schema = spec.returns;
  delete spec.returns;
  spec.task = dedent(String(spec.task ?? ""));
  if (spec.agent == null) delete spec.agent;
  return spec;
}

export function dedent(text: string): string {
  const lines = text.replace(/^[ \t]*\n/, "").replace(/\n[ \t]*$/, "").split("\n");
  const indent = lines.find((l) => l.trim())?.match(/^[ \t]*/)![0] ?? "";
  return indent ? lines.map((l) => (l.startsWith(indent) ? l.slice(indent.length) : l)).join("\n") : lines.join("\n");
}

interface Scope { path: string; next: number; diverged: boolean; parent?: Scope; signal: AbortSignal }
interface Chat { key: string; history: unknown[]; steer: string[]; delivered?: string[]; seeded?: boolean; prompt?: number; cached?: number }   // prompt/cached: the latest call's
const isDiverged = (s: Scope | undefined): boolean => !!s && (s.diverged || isDiverged(s.parent));

function specKey(spec: RunSpec): string {
  const inputs = [spec.agent ?? null, spec.task, spec.tools ?? null, spec.schema ?? null];
  // Added later; only included when set, so older journals still match.
  if (spec.historyFrom !== undefined) inputs.push(`historyFrom:${JSON.stringify(spec.historyFrom)}`);
  for (const k of ["system", "model", "thinking", "provider", "env", "role"] as const) if (spec[k] !== undefined) inputs.push(`${k}:${spec[k]}`);
  if (spec.write !== undefined) inputs.push(`write:${JSON.stringify(spec.write)}`);
  return createHash("sha256").update(JSON.stringify(inputs)).digest("hex").slice(0, 16);
}

async function extract(
  text: string,
  schema: JsonSchema,
  complete: WorkflowDeps["complete"],
): Promise<unknown> {
  const messages = [
    {
      role: "system",
      content: "Convert the text into JSON matching the JSON Schema, using only what the text says. Reply with the JSON value only.",
    },
    { role: "user", content: `JSON Schema:\n${JSON.stringify(schema)}\n\nText:\n${text}` },
  ];
  let problem = "";
  for (let attempt = 0; attempt < 2; attempt++) {
    const reply = await complete(messages);
    try {
      const value = parseJsonReply(reply);
      problem = validate(value, schema) ?? "";
      if (!problem) return value;
    } catch (err) {
      problem = err instanceof Error ? err.message : String(err);
    }
    messages.push({ role: "assistant", content: reply }, { role: "user", content: `Invalid: ${problem}. Reply with corrected JSON only.` });
  }
  throw new Error(`could not get output matching the schema: ${problem}`);
}

export function formatResult(value: unknown): string {
  if (value === undefined) return "(workflow finished without a result)";
  return typeof value === "string" ? value : JSON.stringify(value, null, 2);
}
