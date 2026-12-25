/** Display equations sit to the right of the text, as images and as Unicode. */
import test from "node:test";
import assert from "node:assert/strict";
import { AssistantMessage, type RenderBlock } from "../src/chat/assistant.js";
import { createNodes } from "../src/renderers/pi-tui/nodes.js";

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

function render(blocks: RenderBlock[], width = 40): string[] {
  const msg = new AssistantMessage(createNodes(), () => blocks);
  msg.appendText("x");
  msg.finalize();
  const lines = (msg.node as unknown as { render(w: number): string[] }).render(width);
  return lines.map((l) => l.replace(/\x1b\[[0-9;]*m/g, ""));
}

test("an equation image starts four columns right of the text", () => {
  const lines = render([{ type: "text", text: "a" }, { type: "image", data: PNG }]);
  assert.ok(lines.some((l) => /^ a/.test(l)));
  assert.ok(lines.some((l) => /^ {5}[^ ]/.test(l)), JSON.stringify(lines));
});

test("markdown keeps the non-breaking indent of a Unicode equation", () => {
  const lines = render([{ type: "text", text: "a\n\n\u00a0\u00a0\u00a0\u00a0x²=4\n\nb" }]);
  assert.ok(lines.some((l) => /^\s{5}x²=4\s*$/.test(l)), JSON.stringify(lines));
  assert.ok(!lines.some((l) => l.includes("```")));
});
