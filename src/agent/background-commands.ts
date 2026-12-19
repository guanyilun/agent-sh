import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { BackgroundJobs } from "./background-jobs.js";
import { executeCommand, killSession } from "../utils/executor.js";
import type { Job } from "../utils/jobs.js";

const TAIL_BYTES = 8 * 1024;

export interface BackgroundCommands {
  start(command: string, timeoutMs: number): Job;
}

export function tailText(text: string, bytes = TAIL_BYTES): string {
  return text.length <= bytes ? text : `[… earlier output in the log]\n${text.slice(-bytes)}`;
}

export function lastLine(chunk: string): string {
  const lines = chunk.split("\n").map((l) => l.trim()).filter(Boolean);
  return (lines[lines.length - 1] ?? "").slice(0, 120);
}

/** Shell commands run as background jobs, each streaming to a log file. */
export function createBackgroundCommands(
  jobs: BackgroundJobs,
  opts: { getCwd: () => string; getEnv: () => Record<string, string> },
): BackgroundCommands {
  const logDir = path.join(os.tmpdir(), "agent-sh-jobs");
  let logSeq = 0;
  return {
    start(command, timeoutMs) {
      fs.mkdirSync(logDir, { recursive: true });
      const logPath = path.join(logDir, `${process.pid}-${++logSeq}.log`);
      const log = fs.createWriteStream(logPath);
      let output = () => "";
      const label = `$ ${command.replace(/\s+/g, " ").slice(0, 80)}`;
      return jobs.start(label, (signal, progress) => {
        const { session, done } = executeCommand({
          command, cwd: opts.getCwd(), env: opts.getEnv(), timeout: timeoutMs,
          onOutput: (chunk) => {
            log.write(chunk);
            const line = lastLine(chunk);
            if (line) progress(line);
          },
        });
        output = () => tailText(session.output);
        signal.addEventListener("abort", () => killSession(session), { once: true });
        return done.then(() => {
          log.end();
          return {
            content: `exit code ${session.exitCode}; full log: ${logPath}\n\n${tailText(session.output) || "(no output)"}`,
            isError: session.exitCode !== 0,
          };
        });
      }, { peek: () => output() });
    },
  };
}
