import assert from "node:assert/strict";
import test from "node:test";
import { envBackground, parseBackground } from "../src/theme-detection.js";

test("parses OSC 11 RGB replies terminated by BEL or ST", () => {
  assert.equal(parseBackground("\x1b]11;rgb:0000/0000/0000\x07"), "dark");
  assert.equal(parseBackground("\x1b]11;rgb:ffff/ffff/ffff\x1b\\"), "light");
  assert.equal(parseBackground("\x1b]11;rgb:f/f/f\x07"), "light");
  assert.equal(parseBackground("\x1b]11;rgb:0/0/0\x1b\\"), "dark");
});

test("rejects malformed or unrelated terminal replies", () => {
  for (const input of [
    "", "rgb:ffff/ffff/ffff", "\x1b]10;rgb:ffff/ffff/ffff\x07",
    "\x1b]11;rgb:fffff/0000/0000\x07", "\x1b]11;rgb:gg/00/00\x07",
    "\x1b]11;rgb:ffff/ffff/ffff",
  ]) assert.equal(parseBackground(input), undefined, input);
});

test("uses the background index in COLORFGBG", () => {
  assert.equal(envBackground("15;0"), "dark");
  assert.equal(envBackground("7;7"), "light");
  assert.equal(envBackground("15;8"), "dark");
  assert.equal(envBackground("0;15"), "light");
  for (const value of [undefined, "", "15", "15;x", "15;", "15;-1", "15;1.5", "1;16"]) {
    assert.equal(envBackground(value), undefined, String(value));
  }
});
