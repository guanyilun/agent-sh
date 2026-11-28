/** anthropic-provider: Claude over the native Messages API via a loopback proxy. See README.md. */
import * as crypto from "node:crypto";
import type { ExtensionContext } from "../../../shell/host-types.js";
import { resolveApiKey } from "../../../cli/auth/keys.js";
import { startProxy, type Proxy } from "./proxy.js";
import type { CacheTtl } from "./translate.js";

// https://platform.claude.com/docs/en/models/overview
const DEFAULT_MODELS = ["claude-sonnet-5-5", "claude-opus-5-5", "claude-haiku-5-5"];
const REASONING_LEVELS = ["low", "medium", "high", "xhigh", "max"];

export default async function activate(ctx: ExtensionContext): Promise<void> {
  const agent = ctx.agent;
  if (!agent) return;

  const config = ctx.getExtensionSettings("anthropic-provider", {
    providerId: "anthropic",
    models: [] as string[],
    /** "1h" keeps the cache across longer pauses; writes cost 2x instead of 1.25x. */
    cacheTtl: "5m" as CacheTtl,
    /** Effort for non-streaming fast paths (command suggestions) that set none. */
    fastPathEffort: "low",
    /** Override the API endpoint (default: ANTHROPIC_BASE_URL, else api.anthropic.com). */
    baseURL: "",
  });
  const id = config.providerId;
  const getApiKey = () => resolveApiKey("anthropic").key ?? undefined;
  const models = (config.models.length ? config.models : DEFAULT_MODELS).map((m) => ({
    id: m,
    contextWindow: 1_000_000,
    maxTokens: 128_000,
    modalities: ["text", "image"] as ("text" | "image")[],
    reasoning: true,
    // Carries the turn's content blocks (thinking + signatures) back to the proxy.
    echoReasoning: true,
  }));

  agent.providers.configure(id, {
    reasoningParams: (level) => (level === "off" ? {} : { reasoning_effort: level }),
  });
  const register = (apiKey?: string, baseURL?: string) => ctx.onDispose(agent.providers.register({
    id,
    apiKey,
    baseURL,
    defaultModel: models[0]?.id,
    models,
    supportsReasoningEffort: true,
    reasoningLevels: REASONING_LEVELS,
  }));

  // Listed (keyless) for `auth list`; the loopback port opens only with a key.
  if (!getApiKey()) return register();
  const secret = crypto.randomBytes(24).toString("hex");
  const proxy: Proxy = await startProxy({
    secret,
    getApiKey,
    baseURL: config.baseURL || process.env.ANTHROPIC_BASE_URL || undefined,
    cacheTtl: config.cacheTtl,
    fastPathEffort: config.fastPathEffort,
  });
  ctx.onDispose(() => { void proxy.close(); });
  register(secret, proxy.baseURL);
}
