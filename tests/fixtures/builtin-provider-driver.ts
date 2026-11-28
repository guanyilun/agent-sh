/** Subprocess driver for tests/agent/builtin-provider-activation.test.ts.
 *  Runs activateAgent (every built-in provider activator) and the anthropic-provider extension,
 *  fires core:extensions-loaded, then dumps the registered provider ids
 *  and any agent:register-backend events that fired. */
import { createCore } from "../../src/core/index.js";
import { activateAgent } from "../../src/agent/index.js";
import activateAnthropic from "../../src/agent/extensions/anthropic-provider/index.js";
import type { AppConfig } from "../../src/shell/host-types.js";
import type { ProviderRegistration } from "../../src/agent/host-types.js";

async function main() {
  const core = createCore({} as AppConfig);
  const backendRegistrations: Array<{ name: string }> = [];
  const uiErrors: string[] = [];

  core.bus.on("agent:register-backend" as never, (payload: { name: string }) => {
    backendRegistrations.push({ name: payload.name });
  });
  core.bus.on("ui:error" as never, (payload: { message: string }) => {
    uiErrors.push(payload.message);
  });

  const ctx = core.extensionContext({ quit: () => {} });
  activateAgent(ctx);
  // Built-in extension providers load before core:extensions-loaded, as in boot.ts.
  await activateAnthropic(ctx);

  core.bus.emit("core:extensions-loaded", { names: [] });
  await new Promise((r) => setImmediate(r));

  const { providers } = core.bus.emitPipe("agent:providers", {
    providers: [] as ProviderRegistration[],
  });
  const registeredIds = providers.map((p) => p.id).sort();

  process.stdout.write(JSON.stringify({ registeredIds, backendRegistrations, uiErrors }) + "\n");
  process.exit(0);
}

main().catch((err) => {
  console.error("driver error:", err);
  process.exit(1);
});

// Silence unhandled rejections from openrouter's background fetchModels —
// the driver exits before the in-flight network call lands.
process.on("unhandledRejection", () => {});
