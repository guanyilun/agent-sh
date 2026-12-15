import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import * as pty from "node-pty";

const cli = fileURLToPath(new URL("../../dist/cli/index.js", import.meta.url));

for (const ssh of [false, true]) {
  test(`Codex method prompt via ${ssh ? "SSH provider picker" : "local direct login"}`, { timeout: 10000 }, async t => {
    const home = mkdtempSync(join(tmpdir(), "ash-auth-pty-"));
    const stub = join(home, "mock.mjs");
    writeFileSync(stub, `globalThis.fetch = async url => {
      if (String(url).endsWith("/deviceauth/usercode")) throw Error("mock device selected");
      throw Error("unexpected network request");
    };`);
    const term = pty.spawn(process.execPath, ["--import", stub, cli, "auth", "login", ...(ssh ? [] : ["codex"])], {
      cols: 120, rows: 30,
      env: { HOME: home, AGENT_SH_HOME: join(home, ".agent-sh"), PATH: process.env.PATH,
        ...(ssh ? { SSH_CONNECTION: "localhost" } : {}) },
    });
    t.after(() => {
      try { term.kill(); } catch {}
      rmSync(home, { recursive: true, force: true });
    });
    let text = "";
    let picked = !ssh;
    let answered = false;
    const exit = await new Promise<number>(resolve => {
      term.onExit(e => resolve(e.exitCode));
      term.onData(chunk => {
        text += stripVTControlCharacters(chunk);
        if (!picked && text.includes("Choice [1]")) {
          const id = text.match(/(\d+)\)\s+codex\s/);
          if (!id) return;
          picked = true;
          term.write(id[1] + "\r");
        }
        if (!answered && text.includes("Use device code") && text.includes(ssh ? "Choice [2]" : "Choice [1]")) {
          answered = true;
          term.write(ssh ? "\r" : "2\r");
        }
      });
    });
    assert.equal(exit, 1, text);
    assert.match(text, /1\) Open browser/);
    assert.match(text, /2\) Use device code/);
    assert.match(text, /mock device selected/);
    assert.doesNotMatch(text, /Enter .*API key/);
  });
}
