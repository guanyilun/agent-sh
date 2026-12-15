/** codex-provider: ChatGPT (Codex) subscription as an ash provider via a loopback proxy. See README.md. */
import * as crypto from "node:crypto";
import { CodexProfiles } from "./profiles.js";
import type { ExtensionContext } from "../../../shell/host-types.js";
import { beginLogin, describeAccount, deviceLogin, LoginCancelled, openBrowser, type Credentials, type PendingLogin } from "./auth.js";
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
  const profiles = new CodexProfiles(ctx.getStoragePath("codex-provider"));
  const override = ctx.call?.("config:get-app-config")?.profile as string | undefined;
  let profile = override ?? profiles.active();
  let store = profiles.store(profile);
  let accountId = store.load()?.accountId;
  if (override && !accountId) throw new Error(`Codex profile "${profile}" is not signed in.`);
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
      credentialsForRequest() {
        const pinned = store;
        const expected = accountId;
        const check = (creds: Credentials | null) => {
          if (creds && creds.accountId !== expected) throw new Error("Profile account changed. Select it again with /codex-switch.");
          return creds;
        };
        return {
          getCredentials: () => pinned.getValid().then(check),
          refreshCredentials: stale => pinned.refresh(stale).then(check),
        };
      },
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
  if (accountId) await ensureProxy();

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
      profiles.save(profile, creds);
      accountId = creds.accountId;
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
    accountId = undefined;
    info("codex-logout: signed out. Codex requests will fail until /codex-login.");
  });

  ctx.registerCommand("codex-switch", "Switch this session to another Codex profile", async (args: string) => {
    const name = args.trim();
    if (!name) return info(`Current profile: ${profile}. Signed in: ${profiles.names().join(", ") || "none"}. Use /codex-switch <name>.`);
    try {
      const next = profiles.store(name);
      const creds = next.load();
      if (!creds) return error(`Profile "${name}" is not signed in.`);
      cancelLogin();
      profile = name;
      store = next;
      accountId = creds.accountId;
      await ensureProxy();
      info(`Using Codex profile "${name}" (${describeAccount(creds)}) for this session. Existing conversation history is retained.`);
    } catch (err) {
      error(`codex-switch: ${(err as Error).message}`);
    }
  });

  ctx.registerCommand("codex-status", "Show ChatGPT sign-in and Codex provider status", () => {
    const creds = store.load();
    const account = creds
      ? `signed in (${describeAccount(creds)}); access token ${creds.expires > Date.now() ? "valid until" : "expired at"} `
        + `${new Date(creds.expires).toLocaleString()}, refreshed automatically`
      : "not signed in. Run /codex-login";
    info(`codex-status: profile "${profile}", ${account}\n  provider "${id}" → ${proxy?.baseURL ?? "not started"}\n  models: ${models.map((m) => m.id).join(", ")}`);
  });
}
