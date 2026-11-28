/**
 * Slash commands extension.
 *
 * Registers built-in slash commands on the event bus:
 * - Listens for "command:register" to accept commands from extensions
 * - Responds to "autocomplete:request" pipe for /-prefixed completions
 * - Handles "command:execute" events and dispatches to matching handler
 * - Uses "ui:info"/"ui:error" for user feedback (no direct TUI dependency)
 *
 * Argument completion is composable: any extension can onPipe("autocomplete:request")
 * and check payload.command / payload.commandArgs to add completions for any command.
 */
import "./events.js";
import { palette as p } from "../../utils/palette.js";
import type { ExtensionContext } from "../../shell/host-types.js";
import { discoverSkills, loadSkillContent, type Skill } from "../../agent/skills.js";
import { reloadExtensions } from "../../core/extension-loader.js";

interface SlashCommand {
  name: string;
  description: string;
  handler: (args: string) => Promise<void> | void;
}

export default function activate(ctx: ExtensionContext): void {
  const { bus } = ctx;
  const commands = new Map<string, SlashCommand>();

  const register = (cmd: SlashCommand) => {
    const name = cmd.name.startsWith("/") ? cmd.name : `/${cmd.name}`;
    if (commands.has(name)) {
      throw new Error(`Command "${name}" already registered. Use ctx.adviseCommand() to wrap it.`);
    }
    commands.set(name, { ...cmd, name });
    ctx.define(`command:${name}`, cmd.handler);
  };

  // ── Built-in commands ─────────────────────────────────────────

  register({
    name: "/help",
    description: "Show available commands",
    handler: () => {
      const maxLen = Math.max(...[...commands.values()].map(c => c.name.length));
      const pad = maxLen + 2;
      const lines = [...commands.values()].map(
        (c) => `  ${p.accent}${c.name.padEnd(pad)}${p.reset} ${c.description}`
      );
      bus.emit("ui:info", { message: "Available commands:\n" + lines.join("\n") });
    },
  });

  register({
    name: "/model",
    description: "Cycle to next model, or switch to a specific one",
    handler: (args) => {
      const name = args.trim();
      const { models, active } = bus.emitPipe("config:get-models", { models: [], active: null });
      if (!name) {
        const label = active ? `${active.id} [${active.provider}]` : "none";
        bus.emit("ui:info", { message: `Model: ${label}` });
        return;
      }
      const atIdx = name.lastIndexOf("@");
      const id = atIdx > 0 ? name.slice(0, atIdx) : name;
      const providerHint = atIdx > 0 ? name.slice(atIdx + 1) : undefined;
      const found = models.find((m) => m.id === id && (!providerHint || m.provider === providerHint));
      if (!found) {
        bus.emit("ui:error", { message: `Unknown model: ${name}` });
        return;
      }
      bus.emit("config:switch-model", { id: found.id, provider: found.provider });
    },
  });

  register({
    name: "/thinking",
    description: "Set thinking/reasoning effort level",
    handler: (args) => {
      const level = args.trim();
      if (!level) {
        const { level: current, levels, supported } = bus.emitPipe("config:get-thinking", { level: "off", levels: [], supported: true });
        const status = supported ? current : `${current} (not supported by current model)`;
        bus.emit("ui:info", { message: `Thinking: ${status} (options: ${levels.join(", ")})` });
      } else {
        bus.emit("config:set-thinking", { level });
      }
    },
  });

  register({
    name: "/backend",
    description: "List or switch agent backend",
    handler: (args) => {
      const name = args.trim();
      if (!name) {
        bus.emit("config:list-backends", {});
      } else {
        bus.emit("config:switch-backend", { name });
      }
    },
  });

  register({
    name: "/reload",
    description: "Reload user extensions from ~/.agent-sh/extensions/",
    handler: async () => {
      const names = await reloadExtensions(ctx);
      if (names.length > 0) {
        bus.emit("ui:info", { message: `Reloaded: ${names.join(", ")}` });
      } else {
        bus.emit("ui:info", { message: "No extensions to reload." });
      }
    },
  });

  // Handler form so extensions can trigger reload programmatically
  // (e.g. an ash-callable reload_extensions tool in superash).
  ctx.define("extensions:reload", async () => {
    return await reloadExtensions(ctx);
  });

  // ── Extension registration ────────────────────────────────────

  bus.on("command:register", (cmd) => {
    register(cmd);
  });

  bus.on("command:unregister", ({ name }) => {
    const key = name.startsWith("/") ? name : `/${name}`;
    commands.delete(key);
    // Handler entry retained so external advisors survive a reload of the owner.
  });

  // ── Skill commands (/skill:<name>) ────────────────────────────

  const getSkills = (): Skill[] => {
    const cwd = (ctx.call("cwd") as string) ?? process.cwd();
    return discoverSkills(cwd);
  };

  const handleSkillCommand = (skillName: string, args: string) => {
    const skills = getSkills();
    const skill = skills.find(s => s.name === skillName);
    if (!skill) {
      bus.emit("ui:error", { message: `Unknown skill: ${skillName}` });
      return;
    }

    const content = loadSkillContent(skill);
    if (!content) {
      bus.emit("ui:error", { message: `Failed to load skill: ${skillName}` });
      return;
    }

    const query = args.trim()
      ? `${content}\n\n${args.trim()}`
      : content;
    bus.emit("agent:submit", { query });
  };

  // ── Autocomplete: command names ───────────────────────────────

  bus.onPipe("autocomplete:request", (payload) => {
    if (!payload.buffer.startsWith("/")) return payload;
    // Argument completion is handled by separate pipe handlers below
    if (payload.command) return payload;

    const prefix = payload.buffer.toLowerCase();
    const matching = [...commands.values()]
      .filter((c) => c.name.toLowerCase().startsWith(prefix))
      .map((c) => ({ name: c.name, description: c.description }));

    // Skill commands
    if (prefix.startsWith("/skill:") || "/skill:".startsWith(prefix)) {
      const skills = getSkills();
      for (const skill of skills) {
        const name = `/skill:${skill.name}`;
        if (name.toLowerCase().startsWith(prefix)) {
          matching.push({ name, description: skill.description });
        }
      }
    }

    if (matching.length === 0) return payload;
    return { ...payload, items: [...payload.items, ...matching] };
  });

  // ── Autocomplete: /model arguments ─────────────────────────────

  bus.onPipe("autocomplete:request", (payload) => {
    if (payload.command !== "/model") return payload;
    const partial = (payload.commandArgs ?? "").toLowerCase();
    const { models, active } = bus.emitPipe("config:get-models", { models: [], active: null });
    const counts = new Map<string, number>();
    for (const m of models) counts.set(m.id, (counts.get(m.id) ?? 0) + 1);
    // Rank before truncating: large fetched catalogs (e.g. openrouter) would
    // otherwise crowd out user-configured models past the 15-item cap.
    let providerCfg: Record<string, { models?: unknown[] }> = {};
    try {
      providerCfg = (ctx.call("config:settings")?.get()?.providers ?? {}) as typeof providerCfg;
    } catch { /* no settings service — fall back to catalog order */ }
    const isConfigured = (m: { id: string; provider: string }) =>
      (providerCfg[m.provider]?.models ?? []).some((e) =>
        (typeof e === "string" ? e : (e as { id?: string })?.id) === m.id);
    const tier = (m: { id: string; provider: string }) => {
      if (active && m.id === active.id && m.provider === active.provider) return 0;
      if (active && m.provider === active.provider) return 1;
      if (isConfigured(m)) return 2;
      return 3;
    };
    const matchRank = (id: string) => {
      const lower = id.toLowerCase();
      const base = lower.slice(lower.lastIndexOf("/") + 1);
      return lower.startsWith(partial) || base.startsWith(partial) ? 0 : 1;
    };
    const items = models
      .filter((m) => m.id.toLowerCase().includes(partial))
      .map((m, i) => ({ m, i, t: tier(m), r: matchRank(m.id) }))
      .sort((a, b) => a.t - b.t || a.r - b.r || a.i - b.i)
      .map(({ m }) => m)
      .slice(0, 15)
      .map((m) => {
        const ambiguous = (counts.get(m.id) ?? 0) > 1;
        const qualified = ambiguous ? `${m.id}@${m.provider}` : m.id;
        return {
          name: `/model ${qualified}`,
          description: `[${m.provider}]${active && m.id === active.id && m.provider === active.provider ? " (active)" : ""}`,
        };
      });
    if (items.length === 0) return payload;
    return { ...payload, items: [...payload.items, ...items] };
  });

  // ── Autocomplete: /thinking arguments ─────────────────────────

  bus.onPipe("autocomplete:request", (payload) => {
    if (payload.command !== "/thinking") return payload;
    const partial = (payload.commandArgs ?? "").toLowerCase();
    const { level: current, levels } = bus.emitPipe("config:get-thinking", { level: "off", levels: [], supported: true });
    const items = levels
      .filter((l) => l.startsWith(partial))
      .map((l) => ({
        name: `/thinking ${l}`,
        description: l === current ? "(active)" : "",
      }));
    if (items.length === 0) return payload;
    return { ...payload, items: [...payload.items, ...items] };
  });

  // ── Autocomplete: /backend arguments ──────────────────────────

  bus.onPipe("autocomplete:request", (payload) => {
    if (payload.command !== "/backend") return payload;
    const partial = (payload.commandArgs ?? "").toLowerCase();
    const { names, active } = bus.emitPipe("config:get-backends", { names: [], active: null });
    const items = names
      .filter((n) => n.toLowerCase().startsWith(partial))
      .map((n) => ({
        name: `/backend ${n}`,
        description: n === active ? "(active)" : "",
      }));
    if (items.length === 0) return payload;
    return { ...payload, items: [...payload.items, ...items] };
  });

  // ── Dispatch ──────────────────────────────────────────────────

  bus.on("command:execute", (e) => {
    if (e.name.startsWith("/skill:")) {
      const skillName = e.name.slice("/skill:".length);
      handleSkillCommand(skillName, e.args);
      return;
    }

    const cmd = commands.get(e.name);
    if (cmd) {
      const result = ctx.call(`command:${e.name}`, e.args);
      if (result instanceof Promise) {
        result.catch((err) => {
          bus.emit("ui:error", {
            message: err instanceof Error ? err.message : String(err),
          });
        });
      }
    } else {
      bus.emit("ui:info", {
        message: `Unknown command: ${e.name}. Type /help for available commands.`,
      });
    }
  });
}
