import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { activateAgent } from "../agent/index.js";
import { createCore, type RunConfig } from "../core/index.js";
import { importUserModule } from "../core/import-module.js";
import type { CliConfig } from "./args.js";
import { loadAllExtensions, requireBackends } from "./boot.js";

export interface RunArgs {
  file: string;
  tokens: string[];
  cli: string[];
  /** "" for the file's latest run. */
  resume?: string;
  dryRun: boolean;
  help: boolean;
  /** "" for the newest run. */
  status?: string;
}

const WRAPPED = "AGENT_SH_RUN_WRAPPED";
/** Config keys the CLI itself reads; extensions claim the rest on `run:checks`. */
const OWN_KEYS = ["base", "model", "provider", "hours"];
const RUN_ID = /^\d{8}-\d{6}-[0-9a-f]{4}$/;
const CLI_VALUE_FLAGS = new Set(["--model", "--provider", "--profile", "--api-key", "--base-url", "--backend", "--shell", "-e", "--extensions"]);

export function parseRunArgs(argv: string[]): RunArgs | null {
  const r: Omit<RunArgs, "file"> & { file?: string } = { tokens: [], cli: [], dryRun: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--") { r.tokens.push(...argv.slice(i + 1)); break; }
    if (a === "--resume") r.resume = RUN_ID.test(argv[i + 1] ?? "") ? argv[++i] : "";
    else if (a === "--dry-run") r.dryRun = true;
    else if (a === "--status") r.status = RUN_ID.test(argv[i + 1] ?? "") ? argv[++i] : "";
    else if (a === "--help" || a === "-h") r.help = true;
    else if (a.startsWith("--profile=")) r.cli.push(a);
    else if (CLI_VALUE_FLAGS.has(a)) r.cli.push(a, argv[++i] ?? "");
    else if (!r.file) r.file = a;
    else r.tokens.push(a);
  }
  return r.file || r.status !== undefined ? { ...r, file: r.file ?? "" } : null;
}

export async function runFile(cli: CliConfig, run: RunArgs): Promise<never> {
  const exit = (code: number, message?: string): never => {
    if (message) process.stderr.write(`agent-sh run: ${message}\n`);
    process.exit(code);
  };

  if (run.status !== undefined) return printStatus(cli, run.status);

  const file = path.resolve(run.file);
  if (!fs.existsSync(file)) exit(1, `no such file: ${run.file}`);
  const load = file.endsWith(".py") ? Promise.resolve().then(() => ({ config: pythonConfig(file) })) : importUserModule(file);
  const mod: Record<string, unknown> = await load.catch((err) => exit(1, `could not load ${run.file}: ${err instanceof Error ? err.message : err}`));
  if (!file.endsWith(".py") && typeof (mod.default ?? mod.run) !== "function") exit(1, `${run.file} must export a default function`);
  const config: RunConfig = { ...(mod.config as Record<string, unknown> | undefined), base: path.dirname(file) };

  const core = createCore({
    ...cli,
    model: cli.model ?? (config.model as string | undefined),
    provider: cli.provider ?? (config.provider as string | undefined),
  });
  const { bus } = core;
  bus.on("ui:error", ({ message }) => process.stderr.write(`agent-sh: ${message}\n`));
  bus.on("ui:info", ({ message }) => process.stderr.write(`agent-sh: ${message}\n`));

  // Defined before extensions load, so each can read its section while activating.
  core.handlers.define("run:config", () => config);
  const extCtx = core.extensionContext({ quit: () => process.exit(0) });
  activateAgent(extCtx);
  await loadAllExtensions(extCtx, cli.extensions);
  const has = (name: string) => core.handlers.list().includes(name);

  if (run.help) {
    const text = has("workflow:help") ? await core.handlers.call("workflow:help", { file, module: mod }) as string
      : `Usage: agent-sh run ${run.file} [args...]`;
    process.stdout.write(`${text}\n\nagent-sh run options: --dry-run (no model calls), --resume [run id], --model, --provider, --profile, -e <extension>\n`, () => exit(0));
    return new Promise<never>(() => {});
  }
  if (!run.dryRun) requireBackends(core, cli.backend);

  if (!process.env[WRAPPED] && !run.dryRun) {
    const argv = [process.execPath, ...process.execArgv, ...process.argv.slice(1)];
    const wrapped = bus.emitPipe("run:wrap", { argv, config }).argv;
    if (wrapped !== argv) {
      const child = spawn(wrapped[0]!, wrapped.slice(1), { stdio: "inherit", env: { ...process.env, [WRAPPED]: "1" } });
      process.on("SIGINT", () => child.kill("SIGINT"));
      process.on("SIGTERM", () => child.kill("SIGTERM"));
      child.on("error", (err) => exit(2, `could not start the wrapped run: ${err.message}`));
      child.on("exit", (code, signal) => exit(code ?? (signal === "SIGINT" ? 130 : 1)));
      return new Promise<never>(() => {});
    }
  }

  if (!has("workflow:run-file")) exit(2, "running a workflow file needs the subagents extension.");
  const { problems, handled } = bus.emitPipe("run:checks", { config, problems: [], handled: [...OWN_KEYS] });
  for (const key of Object.keys(config)) {
    if (!handled.includes(key)) problems.push(`config.${key} is set but nothing handles it: check the spelling, or load the extension that enforces it.`);
  }
  if (problems.length && run.dryRun) process.stderr.write(`agent-sh run: (dry run) a real run would refuse to start:\n  - ${problems.join("\n  - ")}\n`);
  else if (problems.length) exit(2, `refusing to start:\n  - ${problems.join("\n  - ")}`);

  const controller = new AbortController();
  let interrupts = 0;
  process.on("SIGINT", () => {
    if (++interrupts > 1) exit(130);
    controller.abort(new Error("interrupted"));
  });
  // SIGTERM (a supervisor stopping the run) also cancels main() first, so the workflow's finally blocks run
  // (state saved, totals recorded); a second one exits at once.
  let terms = 0;
  process.on("SIGTERM", () => {
    if (++terms > 1) exit(143);
    interrupts++;
    controller.abort(new Error("terminated by SIGTERM"));
  });
  const hours = Number(config.hours);
  if (hours > 0) setTimeout(() => controller.abort(new Error(`deadline of ${hours} h reached`)), hours * 3600_000).unref();

  const result = await (core.handlers.call("workflow:run-file", {
    file, module: mod, args: run.tokens.join(" "), tokens: run.tokens, resume: run.resume, dryRun: run.dryRun, config,
    signal: controller.signal,
    progress: (line: string) => process.stderr.write(`${line}\n`),
  }) as Promise<{ content: string; isError: boolean; refused?: boolean }>);
  if (result.refused) exit(2, result.content);
  if (controller.signal.aborted && interrupts) exit(130, "interrupted");
  const reason = controller.signal.aborted ? (controller.signal.reason as Error).message : undefined;
  process.stdout.write(`${result.content}\n`, () => exit(result.isError || reason ? 1 : 0, reason));
  return new Promise<never>(() => {});
}

// A Python file's `config` is read without running the file, so it must be a literal (dict(...) calls are fine).
const PY_CONFIG = `
import ast, json, sys
def lit(n):
    if isinstance(n, ast.Call) and isinstance(n.func, ast.Name) and n.func.id == "dict" and not n.args:
        return {k.arg: lit(k.value) for k in n.keywords}
    if isinstance(n, ast.Dict):
        return {lit(k): lit(v) for k, v in zip(n.keys, n.values)}
    if isinstance(n, (ast.List, ast.Tuple)):
        return [lit(e) for e in n.elts]
    return ast.literal_eval(n)
out = {}
for s in ast.parse(open(sys.argv[1], encoding="utf-8").read()).body:
    if isinstance(s, ast.Assign) and len(s.targets) == 1 and getattr(s.targets[0], "id", None) == "config":
        try:
            out = lit(s.value)
        except ValueError:
            sys.exit("config must be a literal: plain values, lists and dicts")
print(json.dumps(out))
`;

function pythonConfig(file: string): Record<string, unknown> {
  const python = process.env.AGENT_SH_PYTHON || "python3";
  const r = spawnSync(python, ["-B", "-c", PY_CONFIG, file], { encoding: "utf8" });
  if (r.error) throw new Error(`${python} is needed to run a Python file (${r.error.message})`);
  if (r.status !== 0) throw new Error((r.stderr || `python exited ${r.status}`).trim().split("\n").pop()!);
  return JSON.parse(r.stdout);
}

async function printStatus(cli: CliConfig, id: string): Promise<never> {
  const core = createCore(cli);
  core.bus.on("ui:error", ({ message }) => process.stderr.write(`agent-sh: ${message}\n`));
  const extCtx = core.extensionContext({ quit: () => process.exit(0) });
  activateAgent(extCtx);
  await loadAllExtensions(extCtx, cli.extensions);
  if (!core.handlers.list().includes("workflow:status")) {
    process.stderr.write("agent-sh run: --status needs the subagents extension.\n");
    process.exit(2);
  }
  process.stdout.write(`${core.handlers.call("workflow:status", id) as string}\n`, () => process.exit(0));
  return new Promise<never>(() => {});
}
