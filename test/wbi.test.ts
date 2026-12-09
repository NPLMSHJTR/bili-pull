import assert from "node:assert/strict";
import test from "node:test";

import { MIXIN_KEY_TAB, keysFromNav, mixinKey, signQuery } from "../src/wbi.js";

const KEYS = {
  imgKey: "7cd084941338484aae1ad9425b84077c",
  subKey: "4932caff0ff746eab6f01bf08b70ac45",
};

test("mixinKey keeps the first 32 positions of the permutation", () => {
  const mixed = mixinKey(KEYS.imgKey, KEYS.subKey);
  assert.equal(mixed.length, 32);
  const raw = KEYS.imgKey + KEYS.subKey;
  const expected = MIXIN_KEY_TAB.slice(0, 32)
    .map((index) => raw[index] ?? "")
    .join("");
  assert.equal(mixed, expected);
});

test("keysFromNav keeps only the file stem", () => {
  const keys = keysFromNav(
    "https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png",
    "https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png",
  );
  assert.deepEqual(keys, KEYS);
});

test("signQuery sorts keys, injects wts and appends a 32-hex digest", () => {
  const query = signQuery({ cid: 137649199, bvid: "BV1GJ411x7h7" }, KEYS, 1700000000);
  assert.match(query, /^bvid=BV1GJ411x7h7&cid=137649199&wts=1700000000&w_rid=[0-9a-f]{32}$/);
});

test("signQuery is deterministic and changes when the timestamp changes", () => {
  const first = signQuery({ a: 1 }, KEYS, 1700000000);
  const again = signQuery({ a: 1 }, KEYS, 1700000000);
  const later = signQuery({ a: 1 }, KEYS, 1700000001);
  assert.equal(first, again);
  assert.notEqual(first, later);
});

test("signQuery strips the five forbidden characters from values", () => {
  const withChars = signQuery({ q: "a!b'c(d)e*f" }, KEYS, 1700000000);
  const without = signQuery({ q: "abcdef" }, KEYS, 1700000000);
  assert.equal(withChars, without);
});

test("a different mixin key produces a different digest", () => {
  const base = signQuery({ a: 1 }, KEYS, 1700000000);
  const other = signQuery({ a: 1 }, { imgKey: KEYS.subKey, subKey: KEYS.imgKey }, 1700000000);
  assert.notEqual(base, other);
});
