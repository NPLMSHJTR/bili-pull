import assert from "node:assert/strict";
import test from "node:test";

import { cuesToAss, toSrt } from "../src/subtitle.js";

const CUES = [
  { from: 0, to: 1.5, content: "first line" },
  { from: 1.5, to: 2, content: "  " },
  { from: 3600.25, to: 3601, content: "late {tag} line" },
];

test("toSrt skips empty cues and formats hours", () => {
  const srt = toSrt(CUES);
  assert.equal(
    srt,
    "1\n00:00:00,000 --> 00:00:01,500\nfirst line\n\n2\n01:00:00,250 --> 01:00:01,000\nlate {tag} line\n",
  );
});

test("cuesToAss writes a header and one dialogue per non-empty cue", () => {
  const ass = cuesToAss(CUES, "Arial", 20);
  assert.match(ass, /^\[Script Info\]/);
  assert.match(ass, /Style: Default,Arial,20/);
  const dialogues = ass.split("\n").filter((line) => line.startsWith("Dialogue:"));
  assert.equal(dialogues.length, 2);
  assert.match(dialogues[0] ?? "", /^Dialogue: 0,0:00:00\.00,0:00:01\.50,Default,,0,0,0,,first line$/);
});

test("cuesToAss strips braces so the override block cannot be broken", () => {
  const ass = cuesToAss([{ from: 0, to: 1, content: "a{b}c" }]);
  const line = ass.split("\n").filter((entry) => entry.startsWith("Dialogue:")).pop() ?? "";
  const text = line.slice(line.lastIndexOf(",,") + 2);
  assert.equal(text, "abc");
});

test("cuesToAss turns newlines into ASS line breaks", () => {
  const ass = cuesToAss([{ from: 0, to: 1, content: "a\nb" }]);
  assert.match(ass, /a\\Nb/);
});
