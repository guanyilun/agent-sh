import { createServer } from "node:http";
import { once } from "node:events";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const CLI = fileURLToPath(new URL("../../dist/cli/index.js", import.meta.url));
const FIXTURE = `
const b64 = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
const access = b64({ alg: "none" }) + "." + b64({
  "https://api.openai.com/auth": { chatgpt_account_id: "acct-cli-test", chatgpt_plan_type: "plus" },
  "https://api.openai.com/profile": { email: "cli-test@example.com" }
}) + ".signature";
globalThis.fetch = async (input, init = {}) => {
  const url = new URL(typeof input === "string" ? input : input.url);
  const body = String(init.body ?? "");
  if (url.pathname === "/api/accounts/deviceauth/usercode") {
    return Response.json({ device_auth_id: "device-test-id", user_code: "ABCD-EFGH", interval: 0.001 });
  }
  if (url.pathname === "/api/accounts/deviceauth/token") {
    const request = JSON.parse(body);
    if (request.device_auth_id !== "device-test-id" || request.user_code !== "ABCD-EFGH") throw new Error("unexpected device poll body");
    return Response.json({ authorization_code: "authorization-test-code", code_verifier: "device-test-verifier" });
  }
  if (url.pathname === "/oauth/token") {
    const form = new URLSearchParams(body);
    if (form.get("grant_type") !== "authorization_code"
      || form.get("code") !== "authorization-test-code"
      || !form.get("code_verifier")) throw new Error("unexpected token exchange");
    return Response.json({ access_token: access, refresh_token: "refresh-test-token", expires_in: 3600 });
  }
  throw new Error("unexpected network request: " + url);
};
`;

interface RunResult { code: number | null; stderr: string; stdout: string }

function freshHome(): string { return mkdtempSync(join(tmpdir(), "agent-sh-auth-codex-")); }

function runCli(args: string[], home: string, fixturePath?: string): Promise<RunResult> {
  const nodeArgs = [...(fixturePath ? ["--import", fixturePath] : []), CLI, ...args];
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, nodeArgs, {
      timeout: 10000,
      env: {
        PATH: process.env.PATH,
        HOME: home,
        AGENT_SH_HOME: home,
        AGENT_SH_SKIP_SHELL_ENV: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    let stdout = "";
    child.stderr!.on("data", (c) => { stderr += c.toString(); });
    child.stdout!.on("data", (c) => { stdout += c.toString(); });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stderr, stdout }));
  });
}

function installFetchFixture(home: string): string {
  const path = join(home, "mock-fetch.mjs");
  writeFileSync(path, FIXTURE);
  return path;
}

test("auth login codex --device stores Codex credentials without touching API keys", async () => {
  const home = freshHome();
  try {
    const fixture = installFetchFixture(home);
    const { code, stdout, stderr } = await runCli(["auth", "login", "codex", "--device"], home, fixture);
    assert.equal(code, 0, `${stdout}\n${stderr}`);
    assert.match(stdout, /ABCD-EFGH/);
    assert.match(stdout, /cli-test@example\.com|signed in|authenticated/i);

    const authPath = join(home, "codex-provider", "auth.json");
    assert.ok(existsSync(authPath), "Codex auth.json should be written under AGENT_SH_HOME");
    const auth = JSON.parse(readFileSync(authPath, "utf8")) as Record<string, unknown>;
    assert.equal(auth.accountId, "acct-cli-test");
    assert.equal(auth.refresh, "refresh-test-token");
    assert.equal(statSync(authPath).mode & 0o777, 0o600);
    assert.equal(existsSync(join(home, "keys.json")), false, "Codex tokens must not be saved as provider API keys");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("auth list reports Codex signed out and signed in", async () => {
  const home = freshHome();
  try {
    const fixture = installFetchFixture(home);
    const signedOut = await runCli(["auth", "list"], home, fixture);
    assert.equal(signedOut.code, 0, signedOut.stderr);
    assert.match(signedOut.stdout, /codex/i);
    assert.match(signedOut.stdout, /codex.*(not signed in|not configured)/i);

    const login = await runCli(["auth", "login", "codex", "--device"], home, fixture);
    assert.equal(login.code, 0, `${login.stdout}\n${login.stderr}`);
    const signedIn = await runCli(["auth", "list"], home, fixture);
    assert.equal(signedIn.code, 0, signedIn.stderr);
    assert.match(signedIn.stdout, /codex/i);
    assert.match(signedIn.stdout, /cli-test@example\.com|plus|signed in|authenticated/i);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("auth logout codex clears Codex auth.json and leaves keys.json absent", async () => {
  const home = freshHome();
  try {
    const fixture = installFetchFixture(home);
    const login = await runCli(["auth", "login", "codex", "--device"], home, fixture);
    assert.equal(login.code, 0, `${login.stdout}\n${login.stderr}`);
    const authPath = join(home, "codex-provider", "auth.json");
    assert.ok(existsSync(authPath));

    const logout = await runCli(["auth", "logout", "codex"], home, fixture);
    assert.equal(logout.code, 0, `${logout.stdout}\n${logout.stderr}`);
    assert.equal(existsSync(authPath), false);
    assert.equal(existsSync(join(home, "keys.json")), false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("Codex auth rejects invalid flags without making network requests", async () => {
  const home = freshHome();
  try {
    const fixture = installFetchFixture(home);
    const { code, stderr } = await runCli(["auth", "login", "codex", "--invalid"], home, fixture);
    assert.equal(code, 1);
    assert.match(stderr, /unknown|invalid|usage|flag|option/i);
    assert.equal(existsSync(join(home, "codex-provider", "auth.json")), false);
    assert.equal(existsSync(join(home, "keys.json")), false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("browser flag handles a callback and lets Codex alone pass the startup check", async t => {
  const home = freshHome();
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const stub = join(home, "browser.mjs");
  // Use an ephemeral loopback port and simulate the browser returning the matching state.
  writeFileSync(stub, FIXTURE + `
    import http from "node:http";
    import child from "node:child_process";
    import { syncBuiltinESMExports } from "node:module";
    const listen = http.Server.prototype.listen;
    let server;
    http.Server.prototype.listen = function(port, ...args) {
      server = this;
      return listen.call(this, 0, ...args);
    };
    child.spawn = (_, args, options) => {
      const url = new URL(options.env?.AGENT_SH_CODEX_LOGIN_URL ?? args[0]);
      const state = url.searchParams.get("state");
      http.get("http://127.0.0.1:" + server.address().port
        + "/auth/callback?code=authorization-test-code&state=" + state, res => res.resume());
      return { on() { return this; }, unref() {} };
    };
    syncBuiltinESMExports();
  `);
  const result = await runCli(["auth", "login", "codex", "--browser"], home, stub);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /Signed in as cli-test@example.com/);
  assert.doesNotMatch(result.stdout, /Choice|ABCD-EFGH/);
  const keys = new URL("../../dist/cli/auth/keys.js", import.meta.url);
  const check = () => execFileSync(process.execPath, ["--input-type=module", "-e",
    `import { anyProviderConfigured } from "${keys}"; console.log(anyProviderConfigured())`],
    { env: { HOME: home, AGENT_SH_HOME: home }, encoding: "utf8" }).trim();
  assert.equal(check(), "true");
  writeFileSync(join(home, "settings.json"), JSON.stringify({ disabledBuiltins: ["codex-provider"] }));
  assert.equal(check(), "false");
});

test("Codex profiles keep legacy credentials, select the active profile, and log out independently", async () => {
  const home = freshHome();
  try {
    const fixture = installFetchFixture(home);
    const legacy = await runCli(["auth", "login", "codex", "--device"], home, fixture);
    assert.equal(legacy.code, 0, `${legacy.stdout}\n${legacy.stderr}`);
    const defaultPath = join(home, "codex-provider", "auth.json");
    assert.ok(existsSync(defaultPath));

    const login = await runCli(["auth", "login", "codex", "--profile", "work", "--device"], home, fixture);
    assert.equal(login.code, 0, `${login.stdout}\n${login.stderr}`);
    const workPath = join(home, "codex-provider", "profiles", "work.json");
    assert.ok(existsSync(workPath), "work credentials should be stored separately");
    assert.ok(existsSync(defaultPath), "profile login should preserve default credentials");

    const use = await runCli(["auth", "use", "codex", "work"], home, fixture);
    assert.equal(use.code, 0, `${use.stdout}\n${use.stderr}`);
    assert.deepEqual(
      JSON.parse(readFileSync(join(home, "codex-provider", "active.json"), "utf8")),
      { profile: "work" },
    );

    const list = await runCli(["auth", "list"], home, fixture);
    assert.equal(list.code, 0, list.stderr);
    assert.match(list.stdout, /\*.*work|work.*\*/i);

    const logout = await runCli(["auth", "logout", "codex", "--profile", "work"], home, fixture);
    assert.equal(logout.code, 0, `${logout.stdout}\n${logout.stderr}`);
    assert.equal(existsSync(workPath), false);
    assert.ok(existsSync(defaultPath), "profile logout should preserve default credentials");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("Codex profiles reject invalid names and switches without clobbering existing credentials", async () => {
  const home = freshHome();
  try {
    const fixture = installFetchFixture(home);
    const invalid = await runCli(["auth", "login", "codex", "--profile", "../bad", "--device"], home, fixture);
    assert.equal(invalid.code, 1);
    assert.match(invalid.stderr, /invalid|profile|name|usage/i);

    const unknown = await runCli(["auth", "login", "codex", "--profile", "work", "--unknown", "--device"], home, fixture);
    assert.equal(unknown.code, 1);
    assert.match(unknown.stderr, /unknown|invalid|usage|flag|option/i);

    const login = await runCli(["auth", "login", "codex", "--profile", "work", "--device"], home, fixture);
    assert.equal(login.code, 0, `${login.stdout}\n${login.stderr}`);
    const workPath = join(home, "codex-provider", "profiles", "work.json");
    const original = readFileSync(workPath, "utf8");

    writeFileSync(fixture, FIXTURE.replace("acct-cli-test", "another-account"));
    const duplicate = await runCli(["auth", "login", "codex", "--profile", "work", "--device"], home, fixture);
    assert.notEqual(duplicate.code, 0);
    assert.equal(readFileSync(workPath, "utf8"), original, "an existing profile must not be clobbered");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("headless --profile selects the requested account for one launch only", async t => {
  const home = freshHome();
  const accounts: string[] = [];
  const server = createServer((req, res) => {
    req.resume();
    accounts.push(String(req.headers["chatgpt-account-id"]));
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const event of [
      { type: "response.output_text.delta", delta: "OK" },
      { type: "response.completed", response: { status: "completed" } },
    ]) res.write("data: " + JSON.stringify(event) + "\n\n");
    res.end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
    rmSync(home, { recursive: true, force: true });
  });
  const fixture = installFetchFixture(home);
  const address = server.address();
  assert.ok(address && typeof address === "object");
  writeFileSync(join(home, "settings.json"), JSON.stringify({
    "codex-provider": { upstreamURL: "http://127.0.0.1:" + address.port, models: ["test"] },
  }));
  for (const name of ["work", "personal"]) {
    writeFileSync(fixture, FIXTURE.replace("acct-cli-test", name));
    const login = await runCli(["auth", "login", "codex", "--device", "--profile", name], home, fixture);
    assert.equal(login.code, 0, login.stderr);
  }
  for (const options of [["--provider", "codex", "--profile", "work"], []]) {
    const result = await runCli([...options, "-p", "test", "--no-stdin"], home);
    assert.equal(result.code, 0, result.stderr);
  }
  const unknown = await runCli(["--profile", "missing", "-p", "test", "--no-stdin"], home);
  assert.equal(unknown.code, 1);
  assert.deepEqual(accounts, ["work", "personal"]);
});
