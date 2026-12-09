import assert from "node:assert/strict";
import test from "node:test";

import { parseDanmakuSegment } from "../src/danmaku.js";
import { readFields, readVarint } from "../src/protobuf.js";

function varint(value: number): number[] {
  const out: number[] = [];
  let rest = value;
  for (;;) {
    const byte = rest % 128;
    rest = Math.floor(rest / 128);
    if (rest === 0) {
      out.push(byte);
      return out;
    }
    out.push(byte | 0x80);
  }
}

function message(fieldNumber: number, payload: readonly number[]): number[] {
  return [...varint(fieldNumber * 8 + 2), ...varint(payload.length), ...payload];
}

function numeric(fieldNumber: number, value: number): number[] {
  return [...varint(fieldNumber * 8), ...varint(value)];
}

function text(fieldNumber: number, value: string): number[] {
  return message(fieldNumber, [...Buffer.from(value, "utf8")]);
}

function element(progress: number, mode: number, fontSize: number, colour: number, content: string): number[] {
  return [
    ...numeric(1, 123456789),
    ...numeric(2, progress),
    ...numeric(3, mode),
    ...numeric(4, fontSize),
    ...numeric(5, colour),
    ...text(6, "abcdef123456"), // user hash: must be ignored
    ...text(7, content),
    ...numeric(8, 1700000000),
  ];
}

test("readVarint decodes multi-byte values", () => {
  assert.deepEqual(readVarint(Uint8Array.from([0x00]), 0), { value: 0, offset: 1 });
  assert.deepEqual(readVarint(Uint8Array.from([0x7f]), 0), { value: 127, offset: 1 });
  assert.deepEqual(readVarint(Uint8Array.from([0x80, 0x01]), 0), { value: 128, offset: 2 });
  // 300 = 0b1_0010_1100, little-endian groups: 0xAC 0x02
  assert.deepEqual(readVarint(Uint8Array.from([0xac, 0x02]), 0), { value: 300, offset: 2 });
});

test("readVarint handles values above 32 bits", () => {
  const encoded = Uint8Array.from(varint(2 ** 40 + 12345));
  assert.equal(readVarint(encoded, 0).value, 2 ** 40 + 12345);
});

test("readVarint rejects a truncated buffer", () => {
  assert.throws(() => readVarint(Uint8Array.from([0x80]), 0), /truncated varint/);
});

test("readFields separates varint and length-delimited fields", () => {
  const buffer = Uint8Array.from([...numeric(2, 1500), ...text(7, "hi")]);
  const fields = [...readFields(buffer)];
  assert.equal(fields.length, 2);
  assert.equal(fields[0]?.field, 2);
  assert.equal(fields[0]?.varint, 1500);
  assert.equal(fields[1]?.field, 7);
  assert.equal(fields[1]?.bytes?.length, 2);
});

test("readFields reports an unknown wire type instead of skipping it", () => {
  // Wire type 3 (start group) is not supported by this reader.
  const buffer = Uint8Array.from([0x0b]);
  assert.throws(() => [...readFields(buffer)], /unsupported wire type 3/);
});

test("parseDanmakuSegment reads the fields the ASS writer needs and drops the user hash", () => {
  const buffer = Uint8Array.from([
    ...message(1, element(1500, 1, 25, 16711680, "hello & welcome")),
    ...message(1, element(3200, 5, 18, 16777215, "top text")),
  ]);
  const items = parseDanmakuSegment(buffer);
  assert.equal(items.length, 2);
  assert.deepEqual(items[0], {
    timeMs: 1500,
    mode: 1,
    fontSize: 25,
    color: 16711680,
    text: "hello & welcome",
  });
  assert.equal(items[1]?.mode, 5);
  // The hash field (6) is present in the payload but must not surface anywhere.
  assert.equal(JSON.stringify(items).includes("abcdef123456"), false);
});

test("parseDanmakuSegment skips elements without text", () => {
  const buffer = Uint8Array.from([...message(1, element(1000, 1, 25, 0, "   "))]);
  assert.equal(parseDanmakuSegment(buffer).length, 0);
});

test("parseDanmakuSegment ignores unknown top-level fields", () => {
  const buffer = Uint8Array.from([...message(9, [1, 2, 3]), ...message(1, element(1000, 1, 25, 0, "ok"))]);
  assert.equal(parseDanmakuSegment(buffer).length, 1);
});

test("parseDanmakuSegment rejects a truncated element", () => {
  const payload = message(1, element(1000, 1, 25, 0, "ok"));
  payload[1] = 0xff; // claim a length far beyond the buffer
  assert.throws(() => parseDanmakuSegment(Uint8Array.from(payload)), /past the buffer/);
});
