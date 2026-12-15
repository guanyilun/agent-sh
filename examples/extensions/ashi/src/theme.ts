import chalk from "chalk";
import { highlight, type Theme as SyntaxTheme } from "cli-highlight";
import { setPalette } from "agent-sh/utils/palette.js";
import { loadThemePreference } from "./display-config.js";

/** Bundled dark palette, lifted from pi-coding-agent's dark.json. */
const VARS: Record<string, string> = {
  cyan: "#00d7ff",
  blue: "#5f87ff",
  green: "#b5bd68",
  red: "#cc6666",
  yellow: "#ffff00",
  gray: "#808080",
  dimGray: "#666666",
  darkGray: "#505050",
  accent: "#8abeb7",
  selectedBg: "#3a3a4a",
  userMsgBg: "#343541",
  toolPendingBg: "#282832",
  toolSuccessBg: "#283228",
  toolErrorBg: "#3c2828",
};

const RAW = {
  accent: "accent",
  border: "blue",
  borderAccent: "cyan",
  borderMuted: "darkGray",
  success: "green",
  error: "red",
  warning: "yellow",
  muted: "gray",
  dim: "dimGray",
  text: "",
  thinkingText: "gray",
  selectedBg: "selectedBg",
  userMessageBg: "userMsgBg",
  userMessageText: "",
  toolPendingBg: "toolPendingBg",
  toolSuccessBg: "toolSuccessBg",
  toolErrorBg: "toolErrorBg",
  toolTitle: "",
  toolOutput: "gray",
  mdHeading: "#f0c674",
  mdLink: "#81a2be",
  mdLinkUrl: "dimGray",
  mdCode: "accent",
  mdCodeBlock: "green",
  mdCodeBlockBorder: "gray",
  mdQuote: "gray",
  mdQuoteBorder: "gray",
  mdHr: "gray",
  mdListBullet: "accent",
  toolDiffAdded: "green",
  toolDiffRemoved: "red",
  toolDiffContext: "gray",
  bashMode: "yellow",
  bashModePrivate: "green",
} as const;

export type ThemeColor = keyof typeof RAW;

// Soft Paper: leave the terminal canvas alone; use dark ink and muted tints.
const LIGHT_VARS: Record<string, string> = {
  cyan: "#14586B",
  blue: "#294E90",
  green: "#275B36",
  red: "#8C303A",
  yellow: "#735015",
  gray: "#565249",
  dimGray: "#625E54",
  darkGray: "#6E695C",
  accent: "#235E57",
  selectedBg: "#DCD9EA",
  userMsgBg: "#E6DED0",
  toolPendingBg: "#E8E0D5",
  toolSuccessBg: "#DFE8D8",
  toolErrorBg: "#F0DAD7",
  ink: "#383831",
};
const LIGHT_RAW: Partial<Record<ThemeColor, string>> = {
  mdHeading: "yellow",
  mdLink: "blue",
  userMessageText: "ink",
};

function resolve(v: string, vars: Record<string, string>): string {
  if (v === "") return "";
  if (v.startsWith("#")) return v;
  const hex = vars[v];
  if (!hex) throw new Error(`Unknown theme var: ${v}`);
  return hex;
}

function hexToRgb(hex: string): [number, number, number] {
  const c = hex.replace("#", "");
  return [parseInt(c.slice(0, 2), 16), parseInt(c.slice(2, 4), 16), parseInt(c.slice(4, 6), 16)];
}

function fgAnsi(hex: string): string {
  if (hex === "") return "\x1b[39m";
  const [r, g, b] = hexToRgb(hex);
  return `\x1b[38;2;${r};${g};${b}m`;
}

function bgAnsi(hex: string): string {
  if (hex === "") return "\x1b[49m";
  const [r, g, b] = hexToRgb(hex);
  return `\x1b[48;2;${r};${g};${b}m`;
}

class Theme {
  private fgCodes = new Map<ThemeColor, string>();
  private bgCodes = new Map<ThemeColor, string>();
  private syntaxTheme?: SyntaxTheme;
  constructor(readonly isLight: boolean) {
    for (const k of Object.keys(RAW) as ThemeColor[]) {
      const hex = isLight ? resolve(LIGHT_RAW[k] ?? RAW[k], LIGHT_VARS) : resolve(RAW[k], VARS);
      this.fgCodes.set(k, fgAnsi(hex));
      this.bgCodes.set(k, bgAnsi(hex));
    }
    if (isLight) {
      const color = (role: ThemeColor) => (t: string) => this.fg(role, t);
      const keyword = color("mdLink");
      const builtin = color("accent");
      const string = color("error");
      const comment = color("muted");
      this.syntaxTheme = {
        keyword, literal: keyword, class: keyword, name: keyword,
        built_in: builtin, type: builtin, attr: builtin,
        string, regexp: string, deletion: string,
        number: color("success"), addition: color("success"),
        function: color("warning"), comment, doctag: comment, meta: comment, tag: comment,
      };
    }
  }
  highlight(text: string, language: string): string {
    return highlight(text, { language, ignoreIllegals: true, theme: this.syntaxTheme });
  }
  fg(color: ThemeColor, text: string): string { return `${this.fgCodes.get(color)}${text}\x1b[39m`; }
  bg(color: ThemeColor, text: string): string { return `${this.bgCodes.get(color)}${text}\x1b[49m`; }
  bgCode(color: ThemeColor): string { return this.bgCodes.get(color) ?? ""; }
  bold(text: string): string { return chalk.bold(text); }
  dim(text: string): string { return this.isLight ? text : chalk.dim(text); }
  italic(text: string): string { return chalk.italic(text); }
  underline(text: string): string { return chalk.underline(text); }
  strikethrough(text: string): string { return chalk.strikethrough(text); }
}

export const theme = new Theme(loadThemePreference() === "light");

/** Apply shared renderer colors only in the ashi CLI process, when opted in. */
export function applyLightDiffPalette(): void {
  if (!theme.isLight) return;
  setPalette({
    success: fgAnsi(LIGHT_VARS.green),
    error: fgAnsi(LIGHT_VARS.red),
    dim: fgAnsi(LIGHT_VARS.dimGray),
    diffText: fgAnsi(LIGHT_VARS.ink),
    successBg: bgAnsi("#E0EBD9"),
    errorBg: bgAnsi("#F2DDDB"),
    successBgEmph: bgAnsi("#BFD6B8"),
    errorBgEmph: bgAnsi("#E9BEB9"),
  });
}

