import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

// settings.ts resolves AGENT_SH_HOME at import time.
const home = mkdtempSync(join(tmpdir(), "ashi-theme-"));
process.env.AGENT_SH_HOME = home;
const settings = join(home, "settings.json");
writeFileSync(settings, JSON.stringify({ ashi: { theme: "light" } }));
test.after(() => rmSync(home, { recursive: true, force: true }));

const { applyDiffPalette, theme } = await import("../src/theme.js");
const { loadThemePreference } = await import("../src/display-config.js");
const { reloadSettings } = await import("agent-sh/settings");
const { computeDiff } = await import("agent-sh/utils/diff.js");
const { renderDiff } = await import("agent-sh/utils/diff-renderer.js");
const { palette, resetPalette } = await import("agent-sh/utils/palette.js");
const strip = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, "");

test("Soft Paper uses explicit dark user text and light message fill", () => {
  assert.equal(theme.isLight, true);
  assert.equal(theme.fg("userMessageText", "hello"), "\x1b[38;2;56;56;49mhello\x1b[39m");
  assert.equal(theme.bgCode("userMessageBg"), "\x1b[48;2;230;222;208m");
});

test("light syntax highlighting keeps code intact and uses dark accent colors", () => {
  const code = 'const name = "hello"; // comment';
  const highlighted = theme.highlight(code, "typescript");
  assert.equal(strip(highlighted), code);
  assert.ok(highlighted.includes(theme.fg("mdLink", "const")));
  assert.ok(highlighted.includes(theme.fg("error", '"hello"')));
});

test("light diffs retain row and inline backgrounds and use dark text", (t) => {
  const diff = computeDiff("const n = 1;\n", "const n = 2;\n");
  const opts = { width: 60, mode: "unified", syntaxHighlight: false, gutterLine: false } as const;
  const dark = renderDiff(diff, opts).join("\n");
  assert.ok(dark.includes("\x1b[97m"));

  applyDiffPalette();
  t.after(resetPalette);
  const [header, removed, added] = renderDiff(diff, opts);
  assert.ok(header);
  assert.ok(removed.startsWith(palette.errorBg));
  assert.ok(added.startsWith(palette.successBg));
  assert.ok(removed.includes(`${palette.errorBgEmph}1`));
  assert.ok(added.includes(`${palette.successBgEmph}2`));
  assert.ok(added.includes("\x1b[38;2;56;56;49m"));
  assert.deepEqual([strip(removed).trimEnd(), strip(added).trimEnd()], ["1 - const n = 1;", "1 + const n = 2;"]);
});

test("the theme defaults to auto and honors explicit modes", () => {
  for (const value of [undefined, "auto", "dark", "light", "terminal", "unknown"]) {
    writeFileSync(settings, JSON.stringify({ ashi: { theme: value } }));
    reloadSettings();
    assert.equal(loadThemePreference(), value && value !== "unknown" ? value : "auto");
  }
});

test("terminal mode inherits the canvas and uses ANSI colors in code and diffs", async t => {
  const styles = await import("../src/theme.js");
  t.after(() => { styles.setTheme("light"); resetPalette(); });
  styles.setTheme("terminal");
  styles.applyDiffPalette();
  const ansi = styles.theme;
  assert.equal(ansi.fg("text", "x"), "\x1b[39mx\x1b[39m");
  assert.equal(ansi.bgCode("userMessageBg"), "\x1b[49m");
  assert.equal(ansi.fg("success", "x"), "\x1b[32mx\x1b[39m");
  const code = ansi.highlight("const n = 2;", "typescript");
  assert.ok(code.includes("\x1b[34mconst"));
  const lines = renderDiff(computeDiff("const n = 1;\n", "const n = 2;\n"), {
    width: 60, mode: "unified", syntaxHighlight: false, gutterLine: false,
  });
  assert.doesNotMatch(code + lines.join(""), /\x1b\[(38|48);2;/);
  assert.ok(lines[1].includes("\x1b[7;31m1"));
  assert.ok(lines[2].includes("\x1b[7;32m2"));
  assert.ok(lines[2].includes("\x1b[27;49m;"));
});

test("dark mode leaves the existing shared diff palette intact", async t => {
  const styles = await import("../src/theme.js");
  t.after(() => styles.setTheme("light"));
  const before = { ...palette };
  styles.setTheme("dark");
  styles.applyDiffPalette();
  assert.deepEqual(palette, before);
});
