import { execSync } from "node:child_process";
import { envBackground, parseBackground } from "./theme-detection.js";

// rawOutput=false keeps OPOST on; renderers emitting lone `\n` staircase without it.
export function applyOutputMode(rawOutput: boolean | undefined): void {
  if (!process.stdin.isTTY) return;
  try {
    execSync(`stty ${rawOutput ? "-opost" : "opost"}`, { stdio: "inherit" });
  } catch { /* best effort */ }
}

/** The reply crosses the network over SSH, so allow for a slow link. */
export function backgroundTimeoutMs(env: NodeJS.ProcessEnv): number {
  return env.SSH_CONNECTION || env.SSH_TTY ? 1000 : 120;
}

/** Ask for the canvas once, before pi-tui takes over stdin. Preserve any typeahead byte for byte. */
export async function detectBackground(
  input: NodeJS.ReadStream = process.stdin,
  output: Pick<NodeJS.WriteStream, "isTTY" | "write"> = process.stdout,
  env = process.env,
  timeoutMs = backgroundTimeoutMs(env),
): Promise<"light" | "dark"> {
  const fallback = envBackground(env.COLORFGBG) ?? "dark";
  if (!input.isTTY || !output.isTTY || env.TERM === "dumb" || input.readableFlowing) return fallback;

  const wasRaw = input.isRaw;
  let buffered = Buffer.alloc(0);
  return new Promise(resolve => {
    const timer = setTimeout(() => finish(fallback), timeoutMs);
    function finish(mode: "dark" | "light") {
      clearTimeout(timer);
      input.off("data", onData);
      input.pause();
      if (buffered.length) input.unshift(buffered);
      if (!wasRaw) input.setRawMode(false);
      resolve(mode);
    }
    function onData(chunk: Buffer | string) {
      buffered = Buffer.concat([buffered, Buffer.from(chunk)]);
      // Latin-1 keeps match offsets identical to byte offsets, even around partial UTF-8 input.
      const reply = /\x1b\]11;[^\x07\x1b]*(?:\x07|\x1b\\)/.exec(buffered.toString("latin1"));
      if (!reply) {
        // Stop buffering if a large paste arrives during startup.
        if (buffered.length > 65536) finish(fallback);
        return;
      }
      buffered = Buffer.concat([buffered.subarray(0, reply.index), buffered.subarray(reply.index + reply[0].length)]);
      finish(parseBackground(reply[0]) ?? fallback);
    }
    if (!wasRaw) input.setRawMode(true);
    input.on("data", onData);
    input.resume();
    output.write("\x1b]11;?\x07");
  });
}
