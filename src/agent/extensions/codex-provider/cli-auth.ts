import * as fs from "node:fs";
import * as path from "node:path";
import { CONFIG_DIR, getExtensionSettings } from "../../../core/settings.js";
import type { ProviderAuthInfo } from "../../../cli/auth/keys.js";
import { beginLogin, describeAccount, deviceLogin, openBrowser, TokenStore } from "./auth.js";

/** Available before sign-in, without starting ash or the inference proxy. */
export function codexAuth(): ProviderAuthInfo {
  const { providerId, originator } = getExtensionSettings("codex-provider", {
    providerId: "codex", originator: "agent-sh",
  });
  const dir = path.join(CONFIG_DIR, "codex-provider");
  const store = new TokenStore(path.join(dir, "auth.json"));
  return {
    id: providerId,
    label: "ChatGPT subscription",
    auth: {
      methods: [
        { id: "browser", label: "Open browser" },
        { id: "device", label: "Use device code (SSH or headless)" },
      ],
      status() {
        const creds = store.load();
        return creds ? `signed in as ${describeAccount(creds)}` : null;
      },
      logout() { store.clear(); },
      async login(method, ui) {
        const creds = method === "device"
          ? await deviceLogin((url, code) => {
            ui.info(`Open ${url}\n\nEnter this one-time code within 15 minutes:\n\n    ${code}\n\n`
              + "Only enter a code you requested. Never share it.\nWaiting for authorization…");
          }, new AbortController().signal)
          : await browserLogin(originator, ui.info);
        fs.mkdirSync(dir, { recursive: true });
        store.save(creds);
        return `Signed in as ${describeAccount(creds)}`;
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
