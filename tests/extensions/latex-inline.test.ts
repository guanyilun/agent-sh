/** Inline `$…$` detection rules in the latex-images extension: prose, currency,
 *  escapes, and code spans must not false-match; real inline math must. */
import test from "node:test";
import assert from "node:assert/strict";
import activate, { escapeMarkdown, latexToUnicode, matchDisplay, matchInline, replaceInline, unicodeInline } from "../../examples/extensions/latex-images.js";

// Sequential ids so the sentinel for each matched span is identifiable.
function withCounter(): (eq: string) => number {
  let n = 0;
  return () => n++;
}
const SENT = (id: number): string => `\x01LI:${id}\x01`;

test("matchInline accepts a simple inline expression", () => {
  const m = matchInline("$x$", 0);
  assert.deepEqual(m, { eq: "x", end: 3 });
});

test("matchInline rejects a space right after the opening $", () => {
  assert.equal(matchInline("$ x$", 0), null);
});

test("matchInline rejects a space right before the closing $", () => {
  assert.equal(matchInline("$x $", 0), null);
});

test("matchInline rejects a digit right after the closing $ (currency)", () => {
  assert.equal(matchInline("$x$5", 0), null);
});

test("matchInline rejects multi-line spans", () => {
  assert.equal(matchInline("$x\ny$", 0), null);
});

test("matchInline honours backslash-escaped dollars inside the span", () => {
  // The \$ is consumed as part of the equation, not treated as the closer.
  const m = matchInline("$a\\$b$", 0);
  assert.deepEqual(m, { eq: "a\\$b", end: 6 });
});

test("replaceInline rewrites real inline math to a sentinel", () => {
  assert.equal(replaceInline("let $x$ be", withCounter()), `let ${SENT(0)} be`);
});

test("replaceInline leaves currency untouched", () => {
  assert.equal(replaceInline("$5 and $10 total", withCounter()), "$5 and $10 total");
});

test("replaceInline skips inline code spans (single and multi backtick)", () => {
  assert.equal(replaceInline("use `$x$` here", withCounter()), "use `$x$` here");
  assert.equal(replaceInline("use ``a $x$ b`` here", withCounter()), "use ``a $x$ b`` here");
});

test("replaceInline keeps scanning after an unmatched backtick", () => {
  // A lone backtick is literal; the $y$ after it must still be rewritten.
  assert.equal(replaceInline("a ` then $y$", withCounter()), `a \` then ${SENT(0)}`);
});

test("replaceInline does not treat escaped dollars as math", () => {
  assert.equal(replaceInline("cost \\$5 each", withCounter()), "cost \\$5 each");
});

test("replaceInline falls back to literal text when register returns null", () => {
  assert.equal(replaceInline("let $x$ be", () => null), "let $x$ be");
});

test("replaceInline handles multiple spans in order", () => {
  assert.equal(
    replaceInline("$a$ and $b$", withCounter()),
    `${SENT(0)} and ${SENT(1)}`,
  );
});

test("latexToUnicode writes simple inline math as Unicode", () => {
  const cases: [string, string][] = [
    ["M", "M"],
    ["N^{1/2}", "N¹ᐟ²"],
    ["\\sigma(\\Omega)", "σ(Ω)"],
    ["10^4", "10⁴"],
    ["10^{10}", "10¹⁰"],
    ["3\\times10^{-11}", "3×10⁻¹¹"],
    ["\\varepsilon_0", "ε₀"],
    ["x_{i+1} \\leq y^2", "xᵢ₊₁ ≤ y²"],
    ["\\frac{1}{2}", "1/2"],
    ["\\frac{a+b}{c}", "(a+b)/c"],
    ["\\sqrt{2}", "√2"],
    ["\\mathbb{R}^n", "ℝⁿ"],
    ["\\hat{x}", "x\u0302"],
    ["T_{\\rm max}", "Tₘₐₓ"],
    ["\\text{SNR} \\approx 5", "SNR ≈ 5"],
    ["\\left( a \\right)", "( a )"],
    ["\\sin\\theta", "sinθ"],
    ["90^\\circ", "90°"],
    ["\\boxed{\n\\text{At most one parent.}\n}", "At most one parent."],
    ["\\boxed{x^2 = 4}", "x² = 4"],
    ["a - b", "a − b"],
    // scripts Unicode lacks are written plainly; the rest still converts
    ["\\Delta_T", "Δ_T"],
    ["h_c", "h_c"],
    ["x_{bc}^{2}", "x_(bc)²"],
    ["e^{i\\pi Q}", "e^(iπQ)"],
    ["\\delta g,\\delta\\tau<2.6\\times10^{-5}(\\Delta_T/1\\,\\mu{\\rm K}')", "δg,δτ<2.6×10⁻⁵(Δ_T/1 μK′)"],
    ["<2.6''\\cdot\\Delta_T", "<2.6′′·Δ_T"],
  ];
  for (const [eq, want] of cases) assert.equal(latexToUnicode(eq), want, eq);
});

test("latexToUnicode keeps the raw form when any part has no faithful Unicode", () => {
  for (const eq of ["\\unknowncommand x", "\\begin{pmatrix}a\\end{pmatrix}", "a & b", "\\hat{xy}", "x^{", "\\mathbb{W}", "   "]) {
    assert.equal(latexToUnicode(eq), null, eq);
  }
});

test("Unicode output is escaped so markdown and table cells show it as written", () => {
  assert.equal(escapeMarkdown("a_b*c|d"), "a\\_b\\*c\\|d");
  assert.equal(unicodeInline("\\|x\\|"), "‖x‖");
  assert.equal(unicodeInline("a \\mid b"), "a \\| b");
});

test("replaceInline uses the fallback when no image is registered", () => {
  const row = "| $10^4$ | $3\\times10^{-11}$ | $\\sigma(\\Omega)$ at 1 nHz |";
  assert.equal(replaceInline(row, () => null, unicodeInline), "| 10⁴ | 3×10⁻¹¹ | σ(Ω) at 1 nHz |");
  assert.equal(replaceInline("then $\\int_a^b f$ too", () => null, unicodeInline), "then ∫ₐᵇ f too");
  assert.equal(replaceInline("keep $\\foo x$ raw", () => null, unicodeInline), "keep $\\foo x$ raw");
  assert.equal(replaceInline("in $N_b$ terms", () => null, unicodeInline), "in N\\_b terms");
  assert.equal(replaceInline("$$x$$ and $y$", () => null, unicodeInline), "x and y");
  assert.equal(replaceInline("$$x$$ and $y$", () => null), "$$x$$ and $y$");
  assert.equal(replaceInline("$$\\foo$$", () => null, unicodeInline), "$$\\foo$$");
  // an image, when there is one, still wins
  assert.equal(replaceInline("$x$", () => 7, unicodeInline), SENT(7));
});

test("\\(…\\) is inline math", () => {
  assert.equal(replaceInline("let \\(x\\) be", withCounter()), `let ${SENT(0)} be`);
  assert.equal(replaceInline("\\( 10^4 \\)5", () => null, unicodeInline), "10⁴5");
  assert.equal(replaceInline("wraps \\(a\n+ b\\) here", () => null, unicodeInline), "wraps a + b here");
  assert.equal(replaceInline("code `\\(x\\)` and\n```\n\\(y\\)\n```", withCounter()), "code `\\(x\\)` and\n```\n\\(y\\)\n```");
  // no closer: untouched; unconvertible: the source shows, backslashes included
  assert.equal(replaceInline("open \\(x", withCounter()), "open \\(x");
  assert.equal(replaceInline("\\(\\foo\\)", () => null, unicodeInline), "\\\\(\\\\foo\\\\)");
});

test("\\[…\\] is display math, but escaped brackets are not", () => {
  const text = "supplies\n\n\\[\n29\\cdot45=1305\n\\]\n\ndiagonal positions.";
  assert.equal(replaceInline(text, () => null, unicodeInline), "supplies\n\n\u00a0\u00a0\u00a0\u00a029·45=1305\n\ndiagonal positions.");
  assert.deepEqual(matchDisplay("\\[\n1305/9=145.\n\\]", 0), { eq: "1305/9=145.", end: 17 });
  assert.deepEqual(matchDisplay("\\[a \\\\[2pt] b\\]", 0), { eq: "a \\\\[2pt] b", end: 15 });
  for (const s of ["see \\[1\\] and \\[Smith 2020\\]", "\\[x\\](http://a_b)", "- \\[ \\] todo", "`\\[x=1\\]`"]) {
    assert.equal(replaceInline(s, withCounter(), unicodeInline), s);
  }
});

test("only display math on its own line is indented", () => {
  const show = (s: string): string => replaceInline(s, () => null, unicodeInline);
  assert.equal(show("so $$x^2$$ holds"), "so x² holds");
  assert.equal(show("> $$x^2$$."), "> \u00a0\u00a0\u00a0\u00a0x².");
  assert.equal(show("$$\\foo$$"), "$$\\foo$$");
});

type Pipe = { blocks: { type: string; text?: string }[]; images?: boolean };
function activated() {
  const pipes = new Map<string, (p: Pipe) => Pipe>();
  const errors: unknown[] = [];
  const handlers = new Map<string, (...a: unknown[]) => unknown>([["ashi:inline-image:register", () => null]]);
  activate({
    bus: { emit: (n: string, e: unknown) => { if (n === "ui:error") errors.push(e); }, on() {}, onPipe: (n: string, f: (p: Pipe) => Pipe) => pipes.set(n, f) },
    define: (n: string, f: (...a: unknown[]) => unknown) => handlers.set(n, f),
    advise() {}, call: (n: string, ...a: unknown[]) => handlers.get(n)?.(...a), list: () => [...handlers.keys()],
    getExtensionSettings: (_: string, d: object) => d, onDispose() {},
  } as never);
  return { pipe: pipes.get("render:assistant-content")!, errors };
}

test("the extension falls back to Unicode inline math where inline images can't show", () => {
  const { pipe } = activated();
  for (const images of [true, false]) {
    const out = pipe({ images, blocks: [{ type: "text", text: "noise $\\sigma(\\Omega)$ at $10^{-9}$" }] });
    assert.equal(out.blocks[0]!.text, "noise σ(Ω) at 10⁻⁹", `images: ${images}`);
  }
});

test("without latex installed, math still shows as Unicode", () => {
  const PATH = process.env.PATH;
  process.env.PATH = "/nonexistent";
  try {
    const { pipe, errors } = activated();
    assert.deepEqual(errors, []);
    const out = pipe({ images: true, blocks: [{ type: "text", text: "is \\(10^4\\):\n\n\\[\n29\\cdot45\n\\]" }] });
    assert.deepEqual(out.blocks, [{ type: "text", text: "is 10⁴:\n\n\u00a0\u00a0\u00a0\u00a029·45" }]);
  } finally {
    process.env.PATH = PATH;
  }
});

test("with latex, \\[…\\] becomes an image and code keeps its source", (t) => {
  const { pipe } = activated();
  const out = pipe({ images: true, blocks: [{ type: "text", text: "a\n\n\\[\n29\\cdot45\n\\]\n\n`$$x$$`" }] });
  if (out.blocks.length === 1) return t.skip("latex or dvipng missing");
  assert.deepEqual(out.blocks.map((b) => b.type), ["text", "image", "text"]);
  assert.equal(out.blocks[2]!.text, "\n\n`$$x$$`");
});
