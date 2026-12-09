import assert from "node:assert/strict";
import test from "node:test";
import { deflateRawSync, deflateSync } from "node:zlib";

import { decodeEntities, inflatePayload, parseDanmaku, summarize, toAss } from "../src/danmaku.js";

const XML = `<?xml version="1.0" encoding="UTF-8"?><i><chatserver>chat.bilibili.com</chatserver><d p="1.50,1,25,16711680,1700000000,0,abc123,1">hello &amp; welcome</d><d p="3.25,5,18,16777215,1700000001,0,def456,2">top text</d><d p="4.00,4,25,255,1700000002,0,ghi789,3">bottom</d><d p="bad,1,25,0,0,0,x,4">broken time</d><d p="5.00,1,25,0,0,0,y,5">   </d><d p="6.00,7,25,0,0,0,z,6">positioned</d></i>`;

test("inflatePayload accepts raw deflate", () => {
  assert.equal(inflatePayload(deflateRawSync(Buffer.from(XML, "utf8"))), XML);
});

test("inflatePayload accepts zlib-wrapped deflate", () => {
  assert.equal(inflatePayload(deflateSync(Buffer.from(XML, "utf8"))), XML);
});

test("inflatePayload passes through plain XML", () => {
  assert.equal(inflatePayload(Buffer.from(XML, "utf8")), XML);
});

test("inflatePayload rejects bytes that are neither", () => {
  assert.throws(() => inflatePayload(Buffer.from([0x00, 0x01, 0x02, 0x03])), /neither deflate nor plain/);
});

test("decodeEntities handles named and numeric forms", () => {
  assert.equal(decodeEntities("a &amp; b &lt;c&gt; &quot;d&quot; &#39;e&#39;"), "a & b <c> \"d\" 'e'");
  assert.equal(decodeEntities("&#x4e2d;&#25991;"), "中文");
  assert.equal(decodeEntities("&unknown;"), "&unknown;");
});

test("parseDanmaku keeps only usable rows", () => {
  const items = parseDanmaku(XML);
  assert.equal(items.length, 4);
  assert.deepEqual(items[0], {
    timeMs: 1500,
    mode: 1,
    fontSize: 25,
    color: 16711680,
    text: "hello & welcome",
  });
  assert.equal(items[1]?.text, "top text");
  assert.equal(items[3]?.text, "positioned");
});

test("parseDanmaku truncates very long text", () => {
  const long = `<i><d p="1,1,25,0,0,0,h,1">${"x".repeat(500)}</d></i>`;
  assert.equal(parseDanmaku(long, 50)[0]?.text.length, 50);
});

test("summarize counts modes and the time span", () => {
  const stats = summarize(parseDanmaku(XML));
  assert.equal(stats.total, 4);
  assert.equal(stats.scrolling, 1);
  assert.equal(stats.top, 1);
  assert.equal(stats.bottom, 1);
  assert.equal(stats.unsupported, 1);
  assert.equal(stats.firstMs, 1500);
  assert.equal(stats.lastMs, 6000);
});

test("toAss writes a header, styles and one dialogue per comment", () => {
  const ass = toAss(parseDanmaku(XML), { width: 1920, height: 1080 });
  assert.match(ass, /\[Script Info\]/);
  assert.match(ass, /PlayResX: 1920/);
  assert.match(ass, /Style: Scroll/);
  const dialogues = ass.split("\n").filter((line) => line.startsWith("Dialogue:"));
  assert.equal(dialogues.length, 4);
  // Red is 0xFF0000, so ASS wants &H0000FF.
  assert.match(ass, /\\c&H0000FF&/);
  // Scrolling comments move; pinned ones pick a style by mode.
  assert.match(ass, /\\move\(/);
  assert.match(ass, /,Top,,0,0,0,,/);
  assert.match(ass, /,Bottom,,0,0,0,,/);
});

test("toAss escapes braces and backslashes so the override block stays closed", () => {
  const items = parseDanmaku(`<i><d p="1,1,25,0,0,0,h,1">a{b}c\\d</d></i>`);
  const ass = toAss(items);
  const last = ass.split("\n").filter((line) => line.startsWith("Dialogue:")).pop() ?? "";
  // Everything after the final override brace is the visible text.
  const text = last.slice(last.lastIndexOf("}") + 1);
  assert.equal(text.includes("{"), false);
  assert.equal(text.includes("}"), false);
  assert.equal(text, "abc\\\\d");
});
