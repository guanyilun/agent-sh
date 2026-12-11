/** Types for workflow authors: `export default (async (api) => { ... }) satisfies Workflow;` */

export type JsonSchema = Record<string, unknown>;

export interface RunOptions {
  /** Shape shorthand or JSON Schema; the run then resolves to validated data. */
  returns?: JsonSchema | string;
  /** Same as `returns` (older name). */
  schema?: JsonSchema | string;
  /** Ad-hoc subagents only: tool names to allow ([] for none). */
  tools?: string[];
  /** Ad-hoc subagents only: the system prompt. */
  system?: string;
  model?: string;
  /** Another configured provider for this agent (e.g. "codex"); needs `model`.  Default: the run's. */
  provider?: string;
  thinking?: string;
  /** A role from the agent-sh settings (subagents.roles) or the run's config.roles: its model, provider and thinking,
   *  under any given here.  Programs name roles, not models, so a change of models is one settings edit. */
  role?: string;
  label?: string;
  /** Paths this agent may write (files under them); [] makes it read-only.  A tripwire on its write_file/edit_file
   *  and visible shell writes, inside the run's sandbox (which stays the boundary). */
  write?: string[];
  /** Cap on this run's tool-using steps (default: the run's maxIterations). */
  maxSteps?: number;
  /** A file the workflow rewrites while the agent works; re-read before every model call (dynamic context). */
  live?: string;
  /** Shell text run before every shell command of this agent (an environment: `source env.sh; export X=1; umask 077`).
   *  The agent does not see or type it, so it cannot forget it. */
  env?: string;
  /** Compact the run once its prompt passes this many tokens (old tool output is cleared: a file can be re-read, a
   *  command re-run; a very long run also loses its middle steps), instead of only near the model's context window. */
  contextTokens?: number;
  /** Wait for a concurrency slot ahead of the calls already waiting: for a call that continues work which already
   *  held a slot (a later turn, a continuation after compaction), so it does not queue behind new starts.  Not an
   *  input: replay ignores it. */
  priority?: boolean;
  /** agent() only, first turn: start from an earlier run's conversation, rebuilt from its transcripts
   *  ({ run: its id, conversation: the agent's id there }).  A turn that was cut mid-work is included up to its last
   *  complete step, so the new turn can say "you were interrupted; continue". */
  historyFrom?: { run: string; conversation: string };
  /** With `returns`: what happens when the agent stops at its step limit or token budget before submitting.
   *  "error" (default): the run fails with a cut error (the turn's steps stay in an agent()'s conversation, so the
   *  next ask continues them); "extract": a model rebuilds the shape from the partial text, as before 2026-11-27. */
  onCut?: "error" | "extract";
}

export interface RunSpec extends RunOptions {
  /** Named agent; omit for an ad-hoc subagent. */
  agent?: string;
  task: string;
}

export interface AgentHandle {
  /** The next turn of the same conversation; one runs at a time. */
  ask(task: string, options?: RunOptions): Promise<any>;
  /** A message for the agent while it works: delivered once, between its tool rounds, as a user message that stays
   *  in the conversation.  Queued until then (or until its next turn if it is idle). */
  steer(text: string): void;
  /** This conversation's id within the run (with the run's id, what `historyFrom` takes). */
  id: string;
}

export interface WorkflowApi {
  run(agent: string | null, task: string, options?: RunOptions): Promise<any>;
  run(spec: RunSpec): Promise<any>;
  /** Keeps its conversation between ask() calls; `options` apply to every turn. */
  agent(agent: string | null, options?: RunOptions): AgentHandle;
  /** The first result that passes `accept` wins and the other items are cancelled; null if none does. */
  race<T, R>(items: T[], fn: (item: T, index: number) => Promise<R>, accept?: (value: R, item: T, index: number) => unknown): Promise<{ value: R; index: number } | null>;
  /** A failed item becomes null. */
  map<T, R>(items: T[], fn: (item: T, index: number) => Promise<R>): Promise<(R | null)[]>;
  /** Items move through the stages independently; a stage that throws makes its item null. */
  pipeline<T>(items: T[], ...stages: ((prev: any, item: T, index: number) => unknown)[]): Promise<any[]>;
  /** Runs specs concurrently (up to maxConcurrency), in order; a run that fails becomes null. */
  all(specs: RunSpec[]): Promise<any[]>;
  /** The script's own work, saved when done: a resumed run gets the saved result (JSON data) instead of calling fn. */
  checkpoint<T>(name: string, fn: () => T | Promise<T>): Promise<T>;
  args: any;
  /** This run's id (its folder under workflow-runs). */
  runId: string;
  log(message: string): void;
  /** One line in the run's events.jsonl: what the program decided or measured (a check's result, a round, a
   *  promotion), so the run can be read afterwards without parsing the program's own logs. */
  event(kind: string, data?: Record<string, unknown>): void;
  signal: AbortSignal;
  /** Subagent tokens (prompt + completion) this run; run() throws once `total` is spent. */
  budget: { total: number | null; spent(): number; remaining(): number; /** The part of spent() served from the provider's prompt cache. */ cached(): number };
}

export type Workflow = (api: WorkflowApi) => unknown;
