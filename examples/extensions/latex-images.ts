/**
 * LaTeX image overlay extension.
 *
 * Renders $$...$$ (in ashi also \[...\]) equations as inline terminal images using the same
 * pipeline as Emacs org-mode: latex → dvipng.
 *
 * Uses the content transform pipeline (createBlockTransform + ContentBlock)
 * so the extension just defines delimiters and a transform function —
 * no manual buffering, no process.stdout hacks.
 *
 * Inline `$…$` or `\(…\)` math shows as images in ashi on kitty-protocol terminals (kitty,
 * Ghostty); elsewhere simple inline math is written as Unicode text (3×10⁻¹¹).
 *
 * Requirements for images (without them ashi still shows simple math as Unicode):
 *   - latex and dvipng (typically from TeX Live: `brew install --cask mactex`)
 *   - iTerm2, WezTerm, Kitty, or Ghostty terminal
 *
 * Usage:
 *   agent-sh -e ./examples/extensions/latex-images.ts
 */
import { execSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionContext } from "agent-sh/types";

// Settings loaded in activate() via ctx.getExtensionSettings
// inlineScale: inline math font vs ~1 em of text (1.0 ≈ text, <1 smaller).
// inlineUnicode: where images can't show, write simple math as Unicode text.
let config = { dpi: 300, fgColor: "d4d4d4", inlineScale: 1.0, inlineUnicode: true };

let magickBin: string | null = null;
let hasLatex = false;

/** Encode PNG as iTerm2 or Kitty inline image escape sequence. */
function encodeImage(data: Buffer): string {
  const b64 = data.toString("base64");
  if (process.env.TERM_PROGRAM === "iTerm.app" || process.env.TERM_PROGRAM === "WezTerm") {
    return `\x1b]1337;File=inline=1;size=${data.length};preserveAspectRatio=1:${b64}\x07`;
  }
  if (process.env.KITTY_WINDOW_ID || process.env.TERM_PROGRAM === "ghostty") {
    const chunks: string[] = [];
    for (let i = 0; i < b64.length; i += 4096) {
      const chunk = b64.slice(i, i + 4096);
      const isLast = i + 4096 >= b64.length;
      chunks.push(i === 0
        ? `\x1b_Gf=100,t=d,a=T,m=${isLast ? 0 : 1};${chunk}\x1b\\`
        : `\x1b_Gm=${isLast ? 0 : 1};${chunk}\x1b\\`);
    }
    return chunks.join("");
  }
  return "";
}

// ── LaTeX rendering via latex + dvipng ───────────────────────────

const LATEX_TEMPLATE = (equation: string, fg: string) => `
\\documentclass[border=1pt]{standalone}
\\usepackage{amsmath,amssymb,amsfonts}
\\usepackage{xcolor}
\\begin{document}
\\color[HTML]{${fg}}
$\\displaystyle ${equation}$
\\end{document}
`;

// Inline equations: text-style (no \displaystyle) so sizing matches a text line.
const LATEX_INLINE_TEMPLATE = (equation: string, fg: string) => `
\\documentclass[border=1pt]{standalone}
\\usepackage{amsmath,amssymb,amsfonts}
\\usepackage{xcolor}
\\begin{document}
\\color[HTML]{${fg}}
$ ${equation} $
\\end{document}
`;

let tmpDir: string | null = null;
let renderCounter = 0;

function ensureTmpDir(): string {
  if (!tmpDir) {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "latex-img-"));
  }
  return tmpDir;
}

function renderEquation(
  equation: string,
  template: (eq: string, fg: string) => string,
): Buffer | null {
  const dir = ensureTmpDir();
  const idx = renderCounter++;
  const texPath = path.join(dir, `eq${idx}.tex`);
  const dviPath = path.join(dir, `eq${idx}.dvi`);
  const pngPath = path.join(dir, `eq${idx}.png`);

  try {
    fs.writeFileSync(texPath, template(equation, config.fgColor));

    execSync(
      `latex -interaction=nonstopmode -output-directory="${dir}" "${texPath}"`,
      { timeout: 10000, stdio: "pipe", cwd: dir },
    );

    execSync(
      `dvipng -D ${config.dpi} -T tight -bg Transparent --truecolor -o "${pngPath}" "${dviPath}"`,
      { timeout: 10000, stdio: "pipe" },
    );

    return fs.readFileSync(pngPath);
  } catch (err) {
    if (process.env.DEBUG) {
      const msg = err instanceof Error ? (err as any).stderr?.toString() || err.message : String(err);
      process.stderr.write(`[latex-images] render failed: ${msg}\n`);
    }
    return null;
  }
}

const equationCache = new Map<string, Buffer | null>();
function renderEquationCached(equation: string): Buffer | null {
  const key = `d:${equation}`;
  if (!equationCache.has(key)) {
    equationCache.set(key, renderEquation(equation, LATEX_TEMPLATE));
  }
  return equationCache.get(key) ?? null;
}

// 1 TeX pt = 1/72.27 inch; standalone's default body font is 10pt.
const PT_PER_INCH = 72.27;

// Pad each equation's height up to a shared ~1 em reference (transparent, centered)
// so short and tall expressions render at the same font — only their heights differ.
// Cols are derived downstream from this padded height. No-op for already-tall content.
function normalizeInlineHeight(buf: Buffer): Buffer {
  if (!magickBin) return buf;
  const w = buf.readUInt32BE(16);
  const h = buf.readUInt32BE(20);
  const emPx = (config.dpi * 10) / PT_PER_INCH;
  const scale = config.inlineScale > 0 ? config.inlineScale : 1;
  const targetH = Math.round(emPx / scale);
  if (h >= targetH) return buf;
  const dir = ensureTmpDir();
  const idx = renderCounter++;
  const inPath = path.join(dir, `pad${idx}-in.png`);
  const outPath = path.join(dir, `pad${idx}-out.png`);
  try {
    fs.writeFileSync(inPath, buf);
    execSync(
      `${magickBin} "${inPath}" -background none -gravity center -extent ${w}x${targetH} "${outPath}"`,
      { timeout: 10000, stdio: "pipe" },
    );
    return fs.readFileSync(outPath);
  } catch {
    return buf;
  }
}

function renderInlineCached(equation: string): Buffer | null {
  const key = `i:${equation}`;
  if (!equationCache.has(key)) {
    const png = renderEquation(equation, LATEX_INLINE_TEMPLATE);
    equationCache.set(key, png ? normalizeInlineHeight(png) : null);
  }
  return equationCache.get(key) ?? null;
}

const EQ_DELIM = "$$";
// Sets a Unicode display equation off from the text. Non-breaking: markdown drops
// ordinary leading spaces, or reads four of them as a code block.
const DISPLAY_INDENT = "\u00a0".repeat(4);

type Block =
  | { type: "text"; text: string }
  | { type: "image"; data: Buffer }
  | { type: "code-block"; language: string; code: string };
type ContentPipe = { blocks: Block[]; images?: boolean };

/** End of the code span or fence opening at `i`: N backticks close on the next run of exactly N. */
function codeEnd(text: string, i: number): number | null {
  let n = 1;
  while (text[i + n] === "`") n++;
  for (const m of text.slice(i + n).matchAll(/`+/g)) if (m[0].length === n) return i + n + m.index + n;
  return null;
}

/** Whether text[from, to) has its lines to itself, bar quote marks before and punctuation after. */
function standsAlone(text: string, from: number, to: number): boolean {
  return /(^|\n)[ \t>]*$/.test(text.slice(0, from)) && /^[ \t]*[.,;]?[ \t]*(\n|$)/.test(text.slice(to));
}

/** Display math opening at `i`: `$$…$$`, or `\[…\]` when it isn't an escaped bracket such as `\[1\]`. */
export function matchDisplay(text: string, i: number): { eq: string; end: number } | null {
  const bracket = text.startsWith("\\[", i);
  if (!bracket && !text.startsWith(EQ_DELIM, i)) return null;
  const close = text.indexOf(bracket ? "\\]" : EQ_DELIM, i + 2);
  if (close === -1) return null;
  const eq = text.slice(i + 2, close).trim();
  const end = close + 2;
  if (!eq) return null;
  if (bracket) {
    if (/\n\s*\n/.test(eq) || text[end] === "(") return null;
    if (!standsAlone(text, i, end) && !/[\\^_=]/.test(eq)) return null;
  }
  return { eq, end };
}

/** Inline `\(…\)`; may wrap over a line but not a paragraph. */
function matchParen(text: string, i: number): { eq: string; end: number } | null {
  if (!text.startsWith("\\(", i)) return null;
  const close = text.indexOf("\\)", i + 2);
  if (close === -1) return null;
  const inner = text.slice(i + 2, close);
  const eq = inner.replace(/\s+/g, " ").trim();
  return !eq || /\n\s*\n/.test(inner) ? null : { eq, end: close + 2 };
}

/** Turns display math into images; an equation that doesn't render stays in the text. */
function splitEquations(text: string): Block[] {
  const out: Block[] = [];
  let start = 0;
  let i = 0;
  while (i < text.length) {
    if (text[i] === "`") {
      const end = codeEnd(text, i);
      if (end !== null) { i = end; continue; }
      while (text[i] === "`") i++;
      continue;
    }
    const m = matchDisplay(text, i);
    if (m) {
      const png = renderEquationCached(m.eq);
      if (png) {
        if (i > start) out.push({ type: "text", text: text.slice(start, i) });
        out.push({ type: "image", data: png });
        start = m.end;
      }
      i = m.end;
      continue;
    }
    i += text[i] === "\\" ? 2 : 1;
  }
  if (start < text.length) out.push({ type: "text", text: text.slice(start) });
  return out;
}

// ── Inline math ($…$) ────────────────────────────────────────────

// KaTeX-style `$…$` rules so prose/currency don't false-match: no space after the
// opening `$`; no space before the closing `$` and no digit after it; one line; \$.
export function matchInline(text: string, open: number): { eq: string; end: number } | null {
  if (open + 1 >= text.length || /\s/.test(text[open + 1]!)) return null;
  for (let j = open + 1; j < text.length; j++) {
    const ch = text[j]!;
    if (ch === "\n") return null;
    if (ch === "\\") { j++; continue; }
    if (ch !== "$") continue;
    if (/\s/.test(text[j - 1]!)) continue;
    if (/[0-9]/.test(text[j + 1] ?? "")) continue;
    const eq = text.slice(open + 1, j);
    return eq.trim() === "" ? null : { eq, end: j + 1 };
  }
  return null;
}

// Replace inline `$…$` and `\(…\)` with `\x01LI:<id>\x01` sentinels; leaves escapes and
// code untouched.  When register() returns null the span becomes fallback(eq), or stays
// literal when there is none.  Display math still in the text only takes the fallback.
export function replaceInline(
  text: string,
  register: (eq: string) => number | null,
  fallback?: (eq: string) => string | null,
): string {
  // Markdown would drop the backslashes of \( and \[, so escape them to show the source.
  const literal = (from: number, to: number): string =>
    text[from] === "\\" ? escapeMarkdown(text.slice(from, to)) : text.slice(from, to);
  let out = "";
  let i = 0;
  while (i < text.length) {
    const c = text[i]!;
    const display = matchDisplay(text, i);
    if (display) {
      const shown = fallback?.(display.eq) ?? null;
      out += shown === null ? literal(i, display.end) : (standsAlone(text, i, display.end) ? DISPLAY_INDENT : "") + shown;
      i = display.end;
      continue;
    }
    if (c === "$" && text[i + 1] === "$") { out += "$$"; i += 2; continue; }
    const inline = c === "$" ? matchInline(text, i) : matchParen(text, i);
    if (inline) {
      const id = register(inline.eq);
      out += id !== null ? `\x01LI:${id}\x01` : fallback?.(inline.eq) ?? literal(i, inline.end);
      i = inline.end;
      continue;
    }
    if (c === "\\") { out += text.slice(i, i + 2); i += 2; continue; }
    if (c === "`") {
      // An unmatched opening run is literal backticks: keep scanning after it.
      let end = codeEnd(text, i);
      if (end === null) { end = i; while (text[end] === "`") end++; }
      out += text.slice(i, end); i = end; continue;
    }
    out += c; i++;
  }
  return out;
}

// ── Unicode fallback ─────────────────────────────────────────────

// Where inline images can't show (iTerm2, Terminal.app, no image support), simple
// inline math reads better as Unicode text: `3\times10^{-11}` → `3×10⁻¹¹`. A script
// Unicode has no characters for (subscript T, b, c…) is written plainly: `Δ_T`.
// An equation with an unknown command or alignment keeps its raw `$…$`.

const GREEK: Record<string, string> = {
  alpha: "α", beta: "β", gamma: "γ", delta: "δ", epsilon: "ϵ", varepsilon: "ε", zeta: "ζ", eta: "η",
  theta: "θ", vartheta: "ϑ", iota: "ι", kappa: "κ", lambda: "λ", mu: "μ", nu: "ν", xi: "ξ", pi: "π",
  varpi: "ϖ", rho: "ρ", varrho: "ϱ", sigma: "σ", varsigma: "ς", tau: "τ", upsilon: "υ", phi: "ϕ",
  varphi: "φ", chi: "χ", psi: "ψ", omega: "ω",
  Gamma: "Γ", Delta: "Δ", Theta: "Θ", Lambda: "Λ", Xi: "Ξ", Pi: "Π", Sigma: "Σ", Upsilon: "Υ",
  Phi: "Φ", Psi: "Ψ", Omega: "Ω",
};

const SYMBOLS: Record<string, string> = {
  ...GREEK,
  times: "×", cdot: "·", div: "÷", pm: "±", mp: "∓", ast: "∗", star: "⋆", circ: "∘", bullet: "•",
  leq: "≤", le: "≤", geq: "≥", ge: "≥", neq: "≠", ne: "≠", ll: "≪", gg: "≫", approx: "≈", sim: "∼",
  simeq: "≃", cong: "≅", equiv: "≡", propto: "∝", infty: "∞", partial: "∂", nabla: "∇", ell: "ℓ",
  hbar: "ℏ", to: "→", rightarrow: "→", leftarrow: "←", leftrightarrow: "↔", Rightarrow: "⇒",
  Leftarrow: "⇐", Leftrightarrow: "⇔", mapsto: "↦", in: "∈", notin: "∉", ni: "∋", subset: "⊂",
  subseteq: "⊆", supset: "⊃", supseteq: "⊇", cup: "∪", cap: "∩", emptyset: "∅", forall: "∀",
  exists: "∃", neg: "¬", land: "∧", lor: "∨", oplus: "⊕", otimes: "⊗", sum: "∑", prod: "∏",
  int: "∫", oint: "∮", sqrt: "√", angle: "∠", perp: "⊥", parallel: "∥", dagger: "†", degree: "°",
  prime: "′", ldots: "…", cdots: "⋯", dots: "…", langle: "⟨", rangle: "⟩", lfloor: "⌊",
  rfloor: "⌋", lceil: "⌈", rceil: "⌉", vert: "|", mid: "|", Vert: "‖",
  ",": " ", ";": " ", ":": " ", " ": " ", quad: " ", qquad: "  ", "!": "",
  "{": "{", "}": "}", "%": "%", "$": "$", "&": "&", "#": "#", "_": "_", "|": "‖",
};

// Named functions print upright as words.
const FUNCTIONS = new Set(["sin", "cos", "tan", "cot", "sec", "csc", "sinh", "cosh", "tanh", "arcsin",
  "arccos", "arctan", "log", "ln", "lg", "exp", "det", "dim", "ker", "deg", "gcd", "max", "min", "sup",
  "inf", "lim", "arg", "Pr", "mod"]);

// Sizing and spacing that carry no text of their own.
const IGNORED = new Set(["left", "right", "big", "Big", "bigg", "Bigg", "bigl", "bigr", "Bigl", "Bigr",
  "displaystyle", "textstyle", "limits", "nolimits"]);

// Commands whose single argument is shown as-is (fonts, text).
const TEXT_ARG = new Set(["text", "textrm", "textit", "textbf", "mathrm", "mathit", "mathbf", "mathsf",
  "mathtt", "boldsymbol", "operatorname", "rm", "mbox"]);

const BLACKBOARD: Record<string, string> = { N: "ℕ", Z: "ℤ", Q: "ℚ", R: "ℝ", C: "ℂ", P: "ℙ", H: "ℍ", E: "𝔼" };

const ACCENTS: Record<string, string> = { hat: "\u0302", bar: "\u0304", overline: "\u0305", vec: "\u20d7",
  dot: "\u0307", ddot: "\u0308", tilde: "\u0303", widehat: "\u0302", widetilde: "\u0303" };

const SUP: Record<string, string> = {
  "0": "⁰", "1": "¹", "2": "²", "3": "³", "4": "⁴", "5": "⁵", "6": "⁶", "7": "⁷", "8": "⁸", "9": "⁹",
  "+": "⁺", "-": "⁻", "−": "⁻", "=": "⁼", "(": "⁽", ")": "⁾", "/": "ᐟ", " ": "",
  a: "ᵃ", b: "ᵇ", c: "ᶜ", d: "ᵈ", e: "ᵉ", f: "ᶠ", g: "ᵍ", h: "ʰ", i: "ⁱ", j: "ʲ", k: "ᵏ", l: "ˡ", m: "ᵐ",
  n: "ⁿ", o: "ᵒ", p: "ᵖ", r: "ʳ", s: "ˢ", t: "ᵗ", u: "ᵘ", v: "ᵛ", w: "ʷ", x: "ˣ", y: "ʸ", z: "ᶻ",
  A: "ᴬ", B: "ᴮ", D: "ᴰ", E: "ᴱ", G: "ᴳ", H: "ᴴ", I: "ᴵ", J: "ᴶ", K: "ᴷ", L: "ᴸ", M: "ᴹ", N: "ᴺ",
  O: "ᴼ", P: "ᴾ", R: "ᴿ", T: "ᵀ", U: "ᵁ", V: "ⱽ", W: "ᵂ",
  "α": "ᵅ", "β": "ᵝ", "γ": "ᵞ", "δ": "ᵟ", "θ": "ᶿ", "ϕ": "ᵠ", "φ": "ᵠ", "χ": "ᵡ",
  "′": "′", "∗": "*", "†": "†", "∘": "°", "°": "°", "∞": "∞",
};

const SUB: Record<string, string> = {
  "0": "₀", "1": "₁", "2": "₂", "3": "₃", "4": "₄", "5": "₅", "6": "₆", "7": "₇", "8": "₈", "9": "₉",
  "+": "₊", "-": "₋", "−": "₋", "=": "₌", "(": "₍", ")": "₎", " ": "",
  a: "ₐ", e: "ₑ", h: "ₕ", i: "ᵢ", j: "ⱼ", k: "ₖ", l: "ₗ", m: "ₘ", n: "ₙ", o: "ₒ", p: "ₚ", r: "ᵣ",
  s: "ₛ", t: "ₜ", u: "ᵤ", v: "ᵥ", x: "ₓ",
  "β": "ᵦ", "γ": "ᵧ", "ρ": "ᵨ", "ϕ": "ᵩ", "φ": "ᵩ", "χ": "ᵪ",
};

class NoUnicode extends Error {}

/** Unicode for an inline equation, or null when part of it has no faithful plain-text form. */
export function latexToUnicode(eq: string): string | null {
  let i = 0;
  const fail = (): never => { throw new NoUnicode(); };

  // A braced group, a command, or one character: the operand of ^, _, \frac and accents.
  const operand = (): string => {
    while (eq[i] === " ") i++;
    if (i >= eq.length) fail();
    if (eq[i] === "{") return group();
    if (eq[i] === "\\") return command();
    return char(eq[i++]!);
  };
  const group = (): string => {
    i++; // {
    const out = sequence("}");
    if (eq[i] !== "}") fail();
    i++;
    return out;
  };
  const char = (c: string): string => (c === "-" ? "−" : c === "'" ? "′" : c);
  // Unicode scripts when every character has one; else plainly, as `_T` or `_(bc)`.
  const script = (map: Record<string, string>, mark: string): string => {
    const chars = [...operand()];
    if (chars.every((c) => c in map)) return chars.map((c) => map[c]).join("");
    const plain = chars.join("").replace(/\s+/g, "");
    return plain.length <= 1 ? mark + plain : `${mark}(${plain})`;
  };
  const raw = (): string => {
    // The argument of \text and friends: its letters as written.
    while (eq[i] === " ") i++;
    if (eq[i] !== "{") return operand();
    const close = eq.indexOf("}", i);
    if (close === -1) fail();
    const text = eq.slice(i + 1, close);
    i = close + 1;
    return text;
  };
  const command = (): string => {
    i++; // backslash
    let name = eq[i] ?? "";
    if (/[A-Za-z]/.test(name)) {
      let j = i;
      while (j < eq.length && /[A-Za-z]/.test(eq[j]!)) j++;
      name = eq.slice(i, j);
      i = j;
    } else i++;
    if (IGNORED.has(name)) return "";
    if (FUNCTIONS.has(name)) return name;
    if (TEXT_ARG.has(name)) return raw();
    if (name === "boxed" || name === "fbox") return operand().trim(); // a drawn box would break on wrap
    if (name === "mathbb" || name === "Bbb") return [...operand()].map((c) => BLACKBOARD[c] ?? fail()).join("");
    if (name in ACCENTS) {
      const arg = operand();
      return [...arg].length === 1 ? arg + ACCENTS[name] : fail();
    }
    if (name === "frac" || name === "dfrac" || name === "tfrac") {
      const wrap = (s: string) => (/^[\p{L}\p{N}.′]+$/u.test(s) ? s : `(${s})`);
      const num = operand();
      return `${wrap(num)}/${wrap(operand())}`;
    }
    if (name === "sqrt") {
      const arg = operand();
      return /^[\p{L}\p{N}.]+$/u.test(arg) ? `√${arg}` : `√(${arg})`;
    }
    const symbol = SYMBOLS[name] ?? fail();
    // TeX drops the space after a command word: `\delta g` is δg.  Kept after operators (a ≤ b) for legibility.
    if (/^\p{L}$/u.test(symbol)) while (eq[i] === " ") i++;
    return symbol;
  };
  const sequence = (until?: string): string => {
    let out = "";
    while (i < eq.length && eq[i] !== until) {
      const c = eq[i]!;
      if (c === "^") { i++; out += script(SUP, "^"); }
      else if (c === "_") { i++; out += script(SUB, "_"); }
      else if (c === "{") out += group();
      else if (c === "}") fail();
      else if (c === "\\") out += command();
      else if (c === "&") fail();
      else { out += char(c); i++; }
    }
    return out;
  };

  try {
    const out = sequence().replace(/\s+/g, " ").trim();
    return out ? out : null;
  } catch (err) {
    if (err instanceof NoUnicode) return null;
    throw err;
  }
}

/** An equation as markdown-safe Unicode text, or null to keep its raw `$…$`. */
export function unicodeInline(eq: string): string | null {
  const text = latexToUnicode(eq);
  return text === null ? null : escapeMarkdown(text);
}

/** Backslash-escapes what markdown would read as markup, so the text shows as written (`|` too: tables). */
export function escapeMarkdown(s: string): string {
  return s.replace(/[\\`*_[\]<>|~]/g, (c) => `\\${c}`);
}

// ── Extension entry point ────────────────────────────────────────

export default function activate(ctx: ExtensionContext) {
  const { bus } = ctx;

  // Load settings: ~/.agent-sh/settings.json → "latex-images": { dpi, fgColor, inlineScale, inlineUnicode }
  config = ctx.getExtensionSettings("latex-images", config);

  // Check for latex + dvipng
  try {
    execSync("latex --version", { stdio: "ignore", timeout: 3000 });
    execSync("dvipng --version", { stdio: "ignore", timeout: 3000 });
    hasLatex = true;
  } catch {
    hasLatex = false;
    // ashi can still show simple math as Unicode, which needs neither.
    if (ctx.shell || !config.inlineUnicode) {
      bus.emit("ui:error", {
        message: "latex-images: latex and dvipng required (brew install --cask mactex)",
      });
      return;
    }
  }

  // ImageMagick is optional; only used to shrink inline glyphs (config.inlineScale).
  for (const bin of ["magick", "convert"]) {
    try {
      execSync(`${bin} --version`, { stdio: "ignore", timeout: 3000 });
      magickBin = bin;
      break;
    } catch { /* not installed */ }
  }

  if (hasLatex) ctx.define("latex:render-equation", (equation: string): Buffer | null => renderEquationCached(equation));

  if (ctx.shell) {
    // Shell streams output, so it buffers $$ spanning chunks; finalized-content
    // renderers (below) get whole blocks instead.
    ctx.shell.createBlockTransform({
      open: EQ_DELIM,
      close: EQ_DELIM,
      transform(latex: string) {
        const png = renderEquationCached(latex);
        return png ? { type: "image" as const, data: png } : null;
      },
    });

    ctx.advise("render:code-block", (next, language: string, code: string, width: number) => {
      if (language !== "latex" && language !== "tex") return next(language, code, width);
      const png = renderEquationCached(code);
      if (!png) return next(language, code, width);
      ctx.call("render:image", png);
    });
  } else {
    // Cache the id per equation so each image is registered (and transmitted) once.
    const inlineIds = new Map<string, number>();
    const registerInline = (eq: string): number | null => {
      const cached = inlineIds.get(eq);
      if (cached !== undefined) return cached;
      const png = renderInlineCached(eq);
      if (!png) return null;
      const id = ctx.call("ashi:inline-image:register", png) as number | null;
      if (typeof id === "number") inlineIds.set(eq, id);
      return typeof id === "number" ? id : null;
    };

    (bus.onPipe as unknown as (e: string, fn: (p: ContentPipe) => ContentPipe) => void)(
      "render:assistant-content",
      (payload) => {
        const canInline = hasLatex && ctx.list().includes("ashi:inline-image:register");
        const register = canInline ? registerInline : () => null;
        const fallback = config.inlineUnicode ? unicodeInline : undefined;
        // No images here: simple math may still read as Unicode.
        if (!payload.images || !hasLatex) {
          if (!fallback) return payload;
          return {
            ...payload,
            blocks: payload.blocks.map((b) => b.type === "text" ? { ...b, text: replaceInline(b.text, () => null, fallback) } : b),
          };
        }
        return {
          ...payload,
          blocks: payload.blocks.flatMap((b) => {
            if (b.type !== "text") return [b];
            return splitEquations(b.text).map((blk) =>
              blk.type === "text" && (canInline || fallback)
                ? { type: "text" as const, text: replaceInline(blk.text, register, fallback) }
                : blk,
            );
          }),
        };
      },
    );
  }

  process.on("exit", () => {
    if (tmpDir) {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    }
  });
}
