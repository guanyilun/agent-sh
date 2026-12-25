import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import test from "node:test";
import { backgroundTimeoutMs, detectBackground } from "../src/terminal-mode.js";

function terminal() {
  const input = Object.assign(new PassThrough(), {
    isTTY: true,
    isRaw: false,
    setRawMode(raw: boolean) { this.isRaw = raw; return this; },
  });
  const output = Object.assign(new PassThrough(), { isTTY: true });
  return { input, output };
}

test("OSC 11 can span chunks alongside typed input, overriding COLORFGBG", async () => {
  const { input, output } = terminal();
  const result = detectBackground(input as unknown as NodeJS.ReadStream, output, { COLORFGBG: "15;0" });
  assert.equal(output.read().toString(), "\x1b]11;?\x07");
  assert.equal(input.isRaw, true);
  input.write("π\x1b]11;rgb:ff");
  input.write("ff/ffff/ffff\x1b\\typed");
  assert.equal(await result, "light");
  assert.equal(input.read().toString(), "πtyped");
  assert.equal(input.isRaw, false);
  assert.equal(input.listenerCount("data"), 0);
});

test("no response falls back to COLORFGBG and preserves raw mode and pending input", async () => {
  const { input, output } = terminal();
  input.isRaw = true;
  const result = detectBackground(input as unknown as NodeJS.ReadStream, output, { COLORFGBG: "0;15" }, 10);
  input.write("hello");
  assert.equal(await result, "light");
  assert.equal(input.read().toString(), "hello");
  assert.equal(input.isRaw, true);
});

test("no query is emitted to redirected output", async () => {
  const { input, output } = terminal();
  output.isTTY = false;
  assert.equal(await detectBackground(input as unknown as NodeJS.ReadStream, output, {}), "dark");
  assert.equal(output.read(), null);
});

test("waits longer for the reply over SSH", async () => {
  assert.equal(backgroundTimeoutMs({}), 120);
  assert.equal(backgroundTimeoutMs({ SSH_CONNECTION: "a 1 b 22" }), 1000);
  const { input, output } = terminal();
  const result = detectBackground(input as unknown as NodeJS.ReadStream, output, { SSH_TTY: "/dev/pts/0" });
  setTimeout(() => input.write("\x1b]11;rgb:ffff/ffff/ffff\x07"), 250);
  assert.equal(await result, "light");
});
