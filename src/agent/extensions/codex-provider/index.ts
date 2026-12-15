/** codex-provider: ChatGPT (Codex) subscription as an ash provider via a loopback proxy. See README.md. */
import * as crypto from "node:crypto";
import * as path from "node:path";
import type { ExtensionContext } from "../../../shell/host-types.js";
import { beginLogin, describeAccount, deviceLogin, LoginCancelled, openBrowser, TokenStore, type PendingLogin } from "./auth.js";
import { resolveModels } from "./models.js";
import { SESSION_HEADER, startProxy, type Proxy } from "./proxy.js";

const DEFAULT_UPSTREAM = "https://chatgpt.com/backend-api/codex/responses";

export default async function activate(ctx: ExtensionContext): Promise<void> {
  const agent = ctx.agent;
  if (!agent) return; // no ash host

  const config = ctx.getExtensionSettings("codex-provider", {
    providerId: "codex",
    /** Override the model list (default: the Codex client's cache). */
    models: [] as string[],
    upstreamURL: DEFAULT_UPSTREAM,
    originator: "agent-sh",
    credentialsTimeoutMs: 120_000,
    headersTimeoutMs: 10 * 60_000,
    idleTimeoutMs: 30 * 60_000,
  });
  const store = new TokenStore(path.join(ctx.getStoragePath("codex-provider"), "auth.json"));
  const secret = crypto.randomBytes(24).toString("hex");

  const id = config.providerId;
  const models = resolveModels(config.models);
  agent.providers.configure(id, {
    // "off" = server default effort
    reasoningParams: (level) => (level === "off" ? {} : { reasoning_effort: level }),
    requestHeaders: ({ sessionId }): Record<string, string> => (sessionId ? { [SESSION_HEADER]: sessionId } : {}),
  });

  // Started on first sign-in so signed-out sessions don't open a loopback port.
  let proxy: Proxy | null = null;
  let starting: Promise<void> | null = null;
  ctx.onDispose(() => { void proxy?.close(); });
  const ensureProxy = (): Promise<void> => (starting ??= startAndRegister());
  const startAndRegister = async (): Promise<void> => {
    proxy = await startProxy({
      secret,
      upstreamURL: config.upstreamURL,
      originator: config.originator,
      getCredentials: () => store.getValid(),
      refreshCredentials: (stale) => store.refresh(stale),
      credentialsTimeoutMs: config.credentialsTimeoutMs,
      headersTimeoutMs: config.headersTimeoutMs,
      idleTimeoutMs: config.idleTimeoutMs,
    });
    ctx.onDispose(agent.providers.register({
      id,
      apiKey: secret,
      baseURL: proxy.baseURL,
      defaultModel: models[0]?.id,
      models,
      supportsReasoningEffort: true,
    }));
  };
  if (store.load()) await ensureProxy();

  const info = (message: string) => ctx.bus.emit("ui:info", { message });
  const error = (message: string) => ctx.bus.emit("ui:error", { message });
  let pending: { controller: AbortController; browser?: PendingLogin } | undefined;
  function cancelLogin() {
    pending?.controller.abort();
    pending?.browser?.cancel();
    pending = undefined;
  }
  ctx.onDispose(cancelLogin);

  ctx.registerCommand("codex-login", "Sign in with ChatGPT (use --device for SSH)", async (args: string) => {
    const input = args.trim();
    if (input && input !== "--device") {
      if (input.startsWith("--")) return error("Usage: /codex-login [--device | <redirect URL>]");
      if (!pending?.browser) return error("codex-login: no browser sign-in in progress. Run /codex-login first.");
      try {
        pending.browser.supply(input);
      } catch (err) {
        error(`codex-login: ${(err as Error).message}`);
      }
      return;
    }

    cancelLogin();
    const controller = new AbortController();
    pending = { controller };
    const { signal } = controller;
    const result = input === "--device"
      ? deviceLogin((url, code) => {
        if (!signal.aborted) info(`codex-login: open ${url} and enter ${code} within 15 minutes. `
          + "Only enter a code you requested. Never share it. Waiting for authorization…");
      }, signal)
      : beginLogin({ originator: config.originator }).then(login => {
        if (signal.aborted || !pending) {
          login.cancel();
        } else {
          pending.browser = login;
          info(`codex-login: sign in at ${login.url}`);
          openBrowser(login.url);
          if (!login.callbackListening) {
            info("codex-login: port 1455 is busy. After signing in, copy the final URL from the address bar "
              + "and run /codex-login <url>.");
          }
        }
        return login.result;
      });

    // Keep the command prompt available for a pasted redirect, a retry or logout.
    result.then(async (creds) => {
      if (signal.aborted) return;
      store.save(creds);
      await ensureProxy();
      if (!signal.aborted) info(`codex-login: signed in (${describeAccount(creds)}). Provider "${id}" is ready.`);
    }).catch((err) => {
      if (!signal.aborted && !(err instanceof LoginCancelled)) error(`codex-login: ${(err as Error).message}`);
    }).finally(() => {
      if (pending?.controller === controller) pending = undefined;
    });
  });

  ctx.registerCommand("codex-logout", "Forget the stored ChatGPT sign-in", () => {
    cancelLogin();
    store.clear();
    info("codex-logout: signed out. Codex requests will fail until /codex-login.");
  });

  ctx.registerCommand("codex-status", "Show ChatGPT sign-in and Codex provider status", () => {
    const creds = store.load();
    const account = creds
      ? `signed in (${describeAccount(creds)}); access token ${creds.expires > Date.now() ? "valid until" : "expired at"} `
        + `${new Date(creds.expires).toLocaleString()}, refreshed automatically`
      : "not signed in. Run /codex-login";
    info(`codex-status: ${account}\n  provider "${id}" → ${proxy?.baseURL ?? "not started"}\n  models: ${models.map((m) => m.id).join(", ")}`);
  });
}
