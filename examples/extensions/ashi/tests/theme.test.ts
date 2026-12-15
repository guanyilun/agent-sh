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

const { applyLightDiffPalette, theme } = await import("../src/theme.js");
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

  applyLightDiffPalette();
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

test("the setting defaults to dark unless explicitly set to light", () => {
  for (const value of [undefined, "dark", "unknown"]) {
    writeFileSync(settings, JSON.stringify({ ashi: { theme: value } }));
    reloadSettings();
    assert.equal(loadThemePreference(), "dark");
  }
});
