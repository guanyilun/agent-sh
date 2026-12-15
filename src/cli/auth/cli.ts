import * as readline from "node:readline";
import { palette as p } from "../../utils/palette.js";
import {
  KNOWN_PROVIDERS,
  authProviders,
  KEYS_PATH,
  loadKeysFile,
  saveKeysFile,
  resolveApiKey,
  listAllProvidersWithDiscovery,
  findProvider as findProviderById,
  type ProviderAuthInfo,
} from "./keys.js";

export async function runAuth(args: string[]): Promise<void> {
  const sub = args[0];
  if (!sub || sub === "--help" || sub === "-h") {
    printHelp();
    return;
  }
  if (sub === "login" || sub === "logout" || sub === "use") {
    try {
      const rest = args.slice(1);
      if (sub === "use") {
        const profiles = findProviderById(rest[0] ?? "")?.auth?.profiles;
        if (!profiles || rest.length !== 2) throw new Error("Usage: agent-sh auth use <provider> <profile>");
        profiles.use(rest[1]!);
        console.log(`Using ${rest[0]} profile "${rest[1]}" for new sessions.`);
        return;
      }
      const index = rest.indexOf("--profile");
      const profile = index < 0 ? undefined : rest.splice(index, 2)[1];
      if (index >= 0 && (!profile || profile.startsWith("-"))) throw new Error("--profile requires a name");
      if (sub === "login") await runLogin(rest, profile);
      else {
        if (rest.length !== 1 || rest[0]!.startsWith("-")) throw new Error("Usage: agent-sh auth logout <provider> [--profile name]");
        runLogout(rest[0]!, profile);
      }
    } catch (err) {
      console.error(`agent-sh auth: ${(err as Error).message}`);
      process.exit(1);
    }
    return;
  }
  if (sub === "list" || sub === "ls" || sub === "status") {
    await runList();
    return;
  }
  console.error(`agent-sh auth: unknown subcommand "${sub}"`);
  printHelp();
  process.exit(1);
}

function printHelp(): void {
  const builtins = [...KNOWN_PROVIDERS, ...authProviders()].map((p) => p.id).join(" | ");
  console.log(
    `agent-sh auth — manage provider credentials\n\n` +
    `Usage:\n` +
    `  agent-sh auth login [provider] [--profile name] [--browser|--device]\n` +
    `                                  Sign in or store an API key\n` +
    `  agent-sh auth logout <provider> [--profile name]\n` +
    `  agent-sh auth use <provider> <profile>  Select a profile for new sessions\n` +
    `  agent-sh auth list               Show provider authentication status\n\n` +
    `Built-in providers: ${builtins}\n` +
    `Custom providers declared in settings.json are also accepted by id.\n\n` +
    `API keys are stored in ${KEYS_PATH} (chmod 0600).\n` +
    `Resolution order: settings.json > keys.json > env var.\n`,
  );
}

async function runLogin(loginArgs: string[], profile?: string): Promise<void> {
  const modes = loginArgs.filter((arg) => arg === "--browser" || arg === "--device");
  const unknownFlags = loginArgs.filter((arg) => arg.startsWith("--") && arg !== "--browser" && arg !== "--device");
  if (unknownFlags.length || modes.length > 1) {
    console.error("agent-sh auth: invalid or conflicting login flags.");
    process.exit(1);
  }
  const providerArgs = loginArgs.filter((arg) => !arg.startsWith("--"));
  if (providerArgs.length > 1) {
    console.error("Usage: agent-sh auth login [provider] [--profile name] [--browser|--device]");
    process.exit(1);
  }
  const providerArg = providerArgs[0];
  let provider: ProviderAuthInfo | null;
  if (providerArg) {
    const id = providerArg.toLowerCase();
    if (!/^[a-z0-9][a-z0-9_\-./:]*$/.test(id)) {
      console.error(`agent-sh auth: invalid provider id "${providerArg}".`);
      process.exit(1);
    }
    provider = findProviderById(id);
    if (!provider) {
      console.error(
        `${p.warning}Note:${p.reset} no built-in or settings.json provider named "${id}". ` +
        `Storing the key anyway — it will resolve once an extension or settings.json declares the provider.`,
      );
      provider = { id, label: id, unattached: true };
    }
  } else {
    provider = await pickProvider();
  }
  if (!provider) process.exit(1);

  if (profile && !provider.auth?.profiles) throw new Error("Provider does not support profiles");
  if (provider.auth) {
    const methods = provider.auth.methods;
    let method = modes[0] === "--browser" ? "browser" : modes[0] === "--device" ? "device" : "";
    if (method && !methods.some((m) => m.id === method)) {
      console.error(`agent-sh auth: ${provider.label} does not support --${method}.`);
      process.exit(1);
    }
    if (!method) {
      if (!process.stdin.isTTY) {
        console.error("agent-sh auth: OAuth login requires --browser or --device when stdin is not a TTY.");
        process.exit(1);
      }
      const ssh = !!(process.env.SSH_CONNECTION || process.env.SSH_TTY || process.env.SSH_CLIENT);
      const preferred = ssh ? "device" : "browser";
      const fallback = Math.max(0, methods.findIndex(m => m.id === preferred)) + 1;
      console.log(`Sign in with ${provider.label}`);
      methods.forEach((item, i) => console.log(`  ${i + 1}) ${item.label}`));
      const answer = await promptLine(`Choice [${fallback}]: `);
      const choice = Number(answer.trim() || fallback);
      method = methods[choice - 1]?.id ?? "";
      if (!method) {
        console.error("agent-sh auth: invalid or unsupported sign-in choice.");
        process.exit(1);
      }
    }
    const message = await provider.auth.login(method, { info: console.log }, profile);
    console.log(`${p.success}✓${p.reset} ${message}`);
    return;
  }
  if (modes.length) {
    console.error(`agent-sh auth: ${provider.label} does not support OAuth sign-in flags.`);
    process.exit(1);
  }

  const key = await promptSecret(`Enter ${provider.label} API key: `);
  const trimmed = key.trim();
  if (!trimmed) {
    console.error("agent-sh auth: empty key, nothing saved.");
    process.exit(1);
  }
  if (/\s/.test(trimmed)) {
    console.error("agent-sh auth: key contains whitespace; aborting.");
    process.exit(1);
  }

  const keys = { ...loadKeysFile() };
  keys[provider.id] = trimmed;
  saveKeysFile(keys);

  const resolved = resolveApiKey(provider.id);
  console.log(`${p.success}✓${p.reset} Saved ${provider.label} key to ${KEYS_PATH}`);
  if (resolved.source !== "keys-file") {
    console.log(
      `${p.warning}Note:${p.reset} an existing ${sourceLabel(resolved.source, provider)} entry ` +
      `takes precedence; the stored key is shadowed until you remove it.`,
    );
  }
}

function runLogout(providerArg: string, profile?: string): void {
  const id = providerArg.toLowerCase();
  const provider = findProviderById(id);
  if (profile && !provider?.auth?.profiles) throw new Error("Provider does not support profiles");
  if (provider?.auth) {
    provider.auth.logout(profile);
    console.log(`${p.success}✓${p.reset} Signed out of ${provider.label}${profile ? " (" + profile + ")" : ""}.`);
    return;
  }
  const keys = { ...loadKeysFile() };
  if (!(id in keys)) {
    console.log(`agent-sh auth: no stored key for ${id}.`);
    return;
  }
  delete keys[id];
  saveKeysFile(keys);
  console.log(`${p.success}✓${p.reset} Removed ${id} key from ${KEYS_PATH}`);
}

async function runList(): Promise<void> {
  const providers = await listAllProvidersWithDiscovery();
  console.log("Provider authentication status:\n");
  const idWidth = Math.max(...providers.map((p) => p.id.length));
  for (const info of providers) {
    if (info.auth?.profiles) {
      for (const entry of info.auth.profiles.list()) {
        const status = entry.account ? "signed in as " + entry.account : "not configured";
        console.log(`  ${entry.active ? "*" : " "} ${info.id.padEnd(idWidth)}  ${entry.name}  (${status})`);
      }
      continue;
    }
    const status = info.auth?.status();
    const resolved = info.auth ? null : resolveApiKey(info.id);
    const padded = info.id.padEnd(idWidth);
    const marker = info.custom
      ? `  ${p.dim}custom${p.reset}`
      : info.unattached
      ? `  ${p.dim}unattached${p.reset}`
      : "";
    if (status) {
      console.log(`  ${p.success}●${p.reset} ${padded}  ${p.dim}(${status})${p.reset}${marker}`);
    } else if (resolved?.key) {
      console.log(`  ${p.success}●${p.reset} ${padded}  ${p.dim}(${sourceLabel(resolved.source, info)})${p.reset}${marker}`);
    } else if (info.noAuth) {
      console.log(`  ${p.success}●${p.reset} ${padded}  ${p.dim}(no auth required)${p.reset}${marker}`);
    } else {
      console.log(`  ${p.muted}○${p.reset} ${padded}  ${p.dim}(not configured)${p.reset}${marker}`);
    }
  }
  const example = providers[0]!.id;
  console.log(`\n${p.muted}Login with:${p.reset} agent-sh auth login <id>   ${p.dim}(e.g. agent-sh auth login ${example})${p.reset}`);
}

async function pickProvider(): Promise<ProviderAuthInfo | null> {
  if (!process.stdin.isTTY) {
    console.error("agent-sh auth: no provider specified and stdin is not a TTY.");
    return null;
  }
  const providers = await listAllProvidersWithDiscovery();
  console.log("Select a provider:");
  providers.forEach((info, i) => {
    const status = info.auth?.status();
    const resolved = info.auth ? null : resolveApiKey(info.id);
    const tag = status
      ? `${p.dim}(${status})${p.reset}`
      : resolved?.key
      ? `${p.dim}(currently from ${sourceLabel(resolved.source, info)})${p.reset}`
      : info.noAuth
      ? `${p.dim}(no auth required)${p.reset}`
      : `${p.dim}(not configured)${p.reset}`;
    const labelStr = info.custom
      ? `${p.dim}custom${p.reset}`
      : info.unattached
      ? `${p.dim}unattached${p.reset}`
      : `${p.dim}${info.label}${p.reset}`;
    console.log(`  ${i + 1}) ${info.id.padEnd(12)} ${labelStr}  ${tag}`);
  });
  const answer = await promptLine("Choice [1]: ");
  const idx = answer.trim() === "" ? 0 : Number(answer.trim()) - 1;
  if (!Number.isInteger(idx) || idx < 0 || idx >= providers.length) {
    console.error("agent-sh auth: invalid selection.");
    return null;
  }
  return providers[idx]!;
}

function promptLine(question: string): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    let answered = false;
    rl.question(question, (answer) => {
      answered = true;
      rl.close();
      resolve(answer);
    });
    rl.once("SIGINT", () => {
      answered = true;
      rl.close();
      console.error("\nagent-sh auth: login cancelled.");
      process.exit(130);
    });
    rl.once("close", () => {
      if (!answered) {
        console.error("\nagent-sh auth: input closed.");
        process.exit(1);
      }
    });
  });
}

function promptSecret(question: string): Promise<string> {
  return new Promise((resolve) => {
    if (!process.stdin.isTTY) {
      let buf = "";
      process.stdin.setEncoding("utf-8");
      process.stdin.on("data", (chunk: string) => {
        buf += chunk;
        const nl = buf.indexOf("\n");
        if (nl >= 0) {
          process.stdin.pause();
          resolve(buf.slice(0, nl).replace(/\r$/, ""));
        }
      });
      return;
    }

    const stdin = process.stdin;
    const stdout = process.stdout;
    const wasRaw = stdin.isRaw;
    stdout.write(question);
    stdin.resume();
    stdin.setRawMode(true);
    stdin.setEncoding("utf-8");

    let buf = "";
    const finish = (value: string | null): void => {
      stdout.write("\n");
      stdin.removeListener("data", onData);
      stdin.setRawMode(wasRaw);
      stdin.pause();
      if (value === null) process.exit(130);
      resolve(value);
    };
    const onData = (ch: string): void => {
      for (const c of ch) {
        if (c === "\n" || c === "\r" || c === "\x04") {
          finish(buf);
          return;
        }
        if (c === "\x03") {
          finish(null);
          return;
        }
        if (c === "\x7f" || c === "\b") {
          if (buf.length > 0) {
            buf = buf.slice(0, -1);
            stdout.write("\b \b");
          }
          continue;
        }
        if (c < " ") continue;
        buf += c;
        stdout.write("*");
      }
    };
    stdin.on("data", onData);
  });
}

function sourceLabel(source: string, info?: ProviderAuthInfo): string {
  switch (source) {
    case "settings": return "settings.json";
    case "keys-file": return "keys.json";
    case "env": return info ? `$${info.envVar}` : "env var";
    default: return source;
  }
}
