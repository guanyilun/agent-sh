import { getExtensionSettings } from "agent-sh/settings";

export type ToolResultMode = "hidden" | "summary" | "preview";

export interface ToolEntryConfig {
  result: ToolResultMode;
  previewLines: number;
  expandedLines: number;
}

export interface DisplayResolver {
  resolve(name: string, modelDisplay?: Partial<ToolEntryConfig>): ToolEntryConfig;
}

const DEFAULT_ENTRY: ToolEntryConfig = { result: "preview", previewLines: 5, expandedLines: 200 };

const BUILTIN_OVERRIDES: Record<string, Partial<ToolEntryConfig>> = {
  read: { result: "hidden" },
  ls: { result: "hidden" },
  grep: { result: "summary" },
  find: { result: "summary" },
  glob: { result: "summary" },
  bash: { result: "preview" },
  edit: { result: "preview" },
  edit_file: { result: "preview" },
  write: { result: "preview" },
  write_file: { result: "preview" },
};

interface AshiSettings extends Record<string, unknown> {
  display?: Record<string, Partial<ToolEntryConfig>>;
  groupMaxVisible?: number;
  toolDisplay?: string;
  renderer?: string;
  imageScale?: number;
  theme?: string;
}

export type ThemePreference = "auto" | "terminal" | "light" | "dark";

export function loadThemePreference(): ThemePreference {
  const { theme } = getExtensionSettings<AshiSettings>("ashi", {});
  return theme === "light" || theme === "dark" || theme === "terminal" ? theme : "auto";
}

export function loadRendererPreference(): string | undefined {
  const r = getExtensionSettings<AshiSettings>("ashi", {}).renderer;
  return typeof r === "string" && r.trim() ? r.trim() : undefined;
}

export function loadGroupMaxVisible(): number {
  const ashi = getExtensionSettings<AshiSettings>("ashi", {});
  const v = ashi.groupMaxVisible;
  if (typeof v !== "number" || !Number.isFinite(v) || v < 2) return Infinity;
  return Math.floor(v);
}

export type ToolDisplay = "detailed" | "compact";

/** "compact" (default) folds the tool calls between pieces of prose into one line. */
export function loadToolDisplay(): ToolDisplay {
  const v = getExtensionSettings<AshiSettings>("ashi", {}).toolDisplay;
  return v === "detailed" ? "detailed" : "compact";
}

export function loadImageScale(fallback: number): number {
  const v = getExtensionSettings<AshiSettings>("ashi", {}).imageScale;
  if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) return fallback;
  return v;
}

function mergeEntry(base: ToolEntryConfig, patch?: Partial<ToolEntryConfig>): ToolEntryConfig {
  if (!patch) return { ...base };
  return {
    result: patch.result ?? base.result,
    previewLines: patch.previewLines ?? base.previewLines,
    expandedLines: patch.expandedLines ?? base.expandedLines,
  };
}

export function loadDisplayResolver(): DisplayResolver {
  const ashi = getExtensionSettings<AshiSettings>("ashi", {});
  const userDisplay = ashi.display ?? {};
  const userDefault = mergeEntry(DEFAULT_ENTRY, userDisplay.default);
  return {
    resolve(name, modelDisplay) {
      let entry = mergeEntry(userDefault, BUILTIN_OVERRIDES[name]);
      if (modelDisplay) entry = mergeEntry(entry, modelDisplay);
      if (userDisplay[name]) entry = mergeEntry(entry, userDisplay[name]);
      return entry;
    },
  };
}
