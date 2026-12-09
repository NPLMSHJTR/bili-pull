import assert from "node:assert/strict";
import test from "node:test";

import { parseTarget } from "../src/targets.js";

test("recognises a bare bvid", () => {
  assert.deepEqual(parseTarget("BV1GJ411x7h7"), { kind: "video", bvid: "BV1GJ411x7h7" });
});

test("recognises an av number and a full video URL", () => {
  assert.deepEqual(parseTarget("av80433022"), { kind: "video", aid: "80433022" });
  assert.deepEqual(parseTarget("https://www.bilibili.com/video/BV1GJ411x7h7?spm=1"), {
    kind: "video",
    bvid: "BV1GJ411x7h7",
  });
});

test("recognises bangumi episodes and seasons", () => {
  assert.deepEqual(parseTarget("https://www.bilibili.com/bangumi/play/ep508406"), {
    kind: "bangumi",
    epId: 508406,
  });
  assert.deepEqual(parseTarget("https://www.bilibili.com/bangumi/play/ss41492/"), {
    kind: "bangumi",
    seasonId: 41492,
  });
});

test("recognises live rooms, including the h5 path", () => {
  assert.deepEqual(parseTarget("https://live.bilibili.com/21704811"), { kind: "live", roomId: 21704811 });
  assert.deepEqual(parseTarget("https://live.bilibili.com/h5/21704811"), {
    kind: "live",
    roomId: 21704811,
  });
  assert.deepEqual(parseTarget("room:12345"), { kind: "live", roomId: 12345 });
});

test("refuses ambiguous or unrelated input", () => {
  assert.equal(parseTarget("12345"), undefined, "a bare number could be a room or an aid");
  // The video id is recognised even off-site, because the id itself is what matters.
  assert.deepEqual(parseTarget("https://example.com/video/BV1GJ411x7h7"), {
    kind: "video",
    bvid: "BV1GJ411x7h7",
  });
  assert.equal(parseTarget("hello"), undefined);
  assert.equal(parseTarget(""), undefined);
});
