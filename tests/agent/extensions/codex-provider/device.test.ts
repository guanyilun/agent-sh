import assert from "node:assert/strict";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { deviceLogin, LoginCancelled, type Credentials } from "../../../../src/agent/extensions/codex-provider/auth.js";

const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
const accessToken = `${b64({ alg: "none" })}.${b64({
  "https://api.openai.com/auth": { chatgpt_account_id: "device-account" },
})}.sig`;

async function issuer(handler: (req: http.IncomingMessage, res: http.ServerResponse, body: string) => void) {
  const server = http.createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => handler(req, res, body));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { url, close: () => new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve())) };
}

const json = (res: http.ServerResponse, status: number, value: unknown) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(value));
};

test("deviceLogin: displays code, polls through pending responses, and exchanges with PKCE", async () => {
  const polls: Record<string, string>[] = [];
  let exchange: URLSearchParams | undefined;
  let pending = 0;
  const mock = await issuer((req, res, raw) => {
    if (req.url === "/api/accounts/deviceauth/usercode") {
      json(res, 200, { device_auth_id: "device-1", user_code: "ABCD-EFGH", interval: "0.01" });
    } else if (req.url === "/api/accounts/deviceauth/token") {
      polls.push(JSON.parse(raw) as Record<string, string>);
      if (pending++ < 2) { res.writeHead(pending === 1 ? 403 : 404).end(); return; }
      json(res, 200, { authorization_code: "one-time-code", code_challenge: "challenge", code_verifier: "server-verifier" });
    } else if (req.url === "/oauth/token") {
      exchange = new URLSearchParams(raw);
      json(res, 200, { access_token: accessToken, refresh_token: "refresh-1", expires_in: 3600 });
    } else {
      res.writeHead(404).end();
    }
  });
  try {
    let shown: [string, string] | undefined;
    const creds = await deviceLogin((url, code) => { shown = [url, code]; }, new AbortController().signal, { issuer: mock.url });
    assert.deepEqual(shown, [`${mock.url}/codex/device`, "ABCD-EFGH"]);
    assert.equal(polls.length, 3);
    assert.deepEqual(polls[0], { device_auth_id: "device-1", user_code: "ABCD-EFGH" });
    assert.equal(exchange?.get("grant_type"), "authorization_code");
    assert.equal(exchange?.get("code"), "one-time-code");
    assert.equal(exchange?.get("code_verifier"), "server-verifier");
    assert.equal(exchange?.get("redirect_uri"), `${mock.url}/deviceauth/callback`);
    assert.deepEqual(creds, {
      access: accessToken, refresh: "refresh-1", expires: creds.expires, accountId: "device-account",
    } satisfies Credentials);
    assert.ok(creds.expires > Date.now());
  } finally { await mock.close(); }
});

test("deviceLogin: issuer failures reject", async () => {
  const mock = await issuer((_req, res) => { json(res, 503, { error: "unavailable" }); });
  try {
    await assert.rejects(deviceLogin(() => {}, new AbortController().signal, { issuer: mock.url }), /503/);
  } finally { await mock.close(); }
});

test("deviceLogin: abort signal cancels polling", async () => {
  const mock = await issuer((req, res) => {
    if (req.url?.endsWith("usercode")) json(res, 200, { device_auth_id: "d", user_code: "C", interval: 5 });
    else { res.writeHead(403).end(); }
  });
  try {
    const controller = new AbortController();
    const result = deviceLogin(() => {}, controller.signal, { issuer: mock.url });
    setTimeout(() => controller.abort(), 30);
    await assert.rejects(result, LoginCancelled);
  } finally { await mock.close(); }
});

test("deviceLogin: polling honors the configured timeout", async () => {
  const mock = await issuer((req, res) => {
    if (req.url?.endsWith("usercode")) json(res, 200, { device_auth_id: "d", user_code: "C", interval: 1 });
    else { res.writeHead(404).end(); }
  });
  try {
    await assert.rejects(deviceLogin(() => {}, new AbortController().signal, { issuer: mock.url, timeoutMs: 30 }), /timed out/);
  } finally { await mock.close(); }
});
