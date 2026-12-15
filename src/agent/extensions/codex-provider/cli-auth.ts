import { CodexProfiles } from "./profiles.js";
import * as path from "node:path";
import { CONFIG_DIR, getExtensionSettings } from "../../../core/settings.js";
import type { ProviderAuthInfo } from "../../../cli/auth/keys.js";
import { beginLogin, describeAccount, deviceLogin, openBrowser } from "./auth.js";

/** Available before sign-in, without starting ash or the inference proxy. */
export function codexAuth(): ProviderAuthInfo {
  const { providerId, originator } = getExtensionSettings("codex-provider", {
    providerId: "codex", originator: "agent-sh",
  });
  const dir = path.join(CONFIG_DIR, "codex-provider");
  const profiles = new CodexProfiles(dir);
  return {
    id: providerId,
    label: "ChatGPT subscription",
    auth: {
      methods: [
        { id: "browser", label: "Open browser" },
        { id: "device", label: "Use device code (SSH or headless)" },
      ],
      profiles: {
        list() {
          const active = profiles.active();
          return [...new Set([active, ...profiles.names()])].map(name => {
            const creds = profiles.store(name).load();
            return { name, active: name === active, account: creds ? describeAccount(creds) : null };
          });
        },
        use(name) { profiles.use(name); },
      },
      status(name = profiles.active()) {
        const creds = profiles.store(name).load();
        return creds ? `signed in as ${describeAccount(creds)} (${name})` : null;
      },
      logout(name = profiles.active()) { profiles.store(name).clear(); },
      async login(method, ui, name = profiles.active()) {
        profiles.store(name); // Validate before sending an authorization request.
        const creds = method === "device"
          ? await deviceLogin((url, code) => {
            ui.info(`Open ${url}\n\nEnter this one-time code within 15 minutes:\n\n    ${code}\n\n`
              + "Only enter a code you requested. Never share it.\nWaiting for authorization…");
          }, new AbortController().signal)
          : await browserLogin(originator, ui.info);
        profiles.save(name, creds);
        profiles.use(name);
        return `Signed in as ${describeAccount(creds)} (profile ${name})`;
      },
    },
  };
}

async function browserLogin(originator: string, info: (message: string) => void) {
  const login = await beginLogin({ originator });
  if (!login.callbackListening) {
    login.cancel();
    await login.result.catch(() => {});
    throw new Error("Port 1455 is busy. Finish the other sign-in or retry with --device.");
  }
  info(`Sign in with ChatGPT in your browser:\n${login.url}\nWaiting for authorization…`);
  openBrowser(login.url);
  return login.result;
}
