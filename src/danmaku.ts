/**
 * Danmaku in, subtitle file out.
 *
 * Bilibili serves the bullet comments as **deflate-compressed XML** at
 * `/x/v1/dm/list.so`. Two consequences shape this module:
 *
 * - the payload is not JSON and not gzip, so `inflateRawSync` is needed before a
 *   single byte can be read;
 * - the format is flat and regular (`<d p="...">text</d>`), so a full XML parser
 *   would add a dependency for no gain. A targeted scan with entity decoding is
 *   enough, and the tests pin the entity cases that a naive scan gets wrong.
 *
 * The per-comment user hash is deliberately dropped at parse time; see `model`
 * notes in the README. Nothing downstream needs it.
 */

import { inflateRawSync, inflateSync } from "node:zlib";

import { readFields } from "./protobuf.js";

export interface DanmakuItem {
  readonly timeMs: number;
  readonly mode: number;
  readonly fontSize: number;
  readonly color: number;
  readonly text: string;
}

const ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
};

export function decodeEntities(input: string): string {
  return input.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (whole, body: string) => {
    if (body.startsWith("#x") || body.startsWith("#X")) {
      const code = Number.parseInt(body.slice(2), 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : whole;
    }
    if (body.startsWith("#")) {
      const code = Number.parseInt(body.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : whole;
    }
    return ENTITIES[body] ?? whole;
  });
}

/** Inflate the served payload, tolerating a plain (already decompressed) body. */
export function inflatePayload(payload: Uint8Array): string {
  const head = Buffer.from(payload.subarray(0, 2)).toString("latin1");
  if (head.startsWith("<")) return Buffer.from(payload).toString("utf8");
  for (const attempt of [inflateRawSync, inflateSync]) {
    try {
      return attempt(Buffer.from(payload)).toString("utf8");
    } catch {
      // Try the next framing before giving up.
    }
  }
  throw new Error("danmaku payload was neither deflate nor plain XML");
}

export function parseDanmaku(xml: string, maxTextLength = 200): DanmakuItem[] {
  const items: DanmakuItem[] = [];
  const pattern = /<d p="([^"]*)"[^>]*>([\s\S]*?)<\/d>/g;
  for (const match of xml.matchAll(pattern)) {
    const attributes = match[1];
    const body = match[2];
    if (attributes === undefined || body === undefined) continue;
    const fields = attributes.split(",");
    const seconds = Number.parseFloat(fields[0] ?? "");
    if (!Number.isFinite(seconds) || seconds < 0) continue;
    const text = decodeEntities(body).replace(/\s+/g, " ").trim();
    if (text === "") continue;
    items.push({
      timeMs: Math.round(seconds * 1000),
      mode: Number.parseInt(fields[1] ?? "1", 10) || 1,
      fontSize: Number.parseInt(fields[2] ?? "25", 10) || 25,
      color: Number.parseInt(fields[3] ?? "16777215", 10) || 16777215,
      text: text.slice(0, maxTextLength),
    });
  }
  return items;
}

/**
 * Decode one protobuf segment of the full danmaku archive.
 *
 * Only six fields of `DanmakuElem` are read — progress, mode, font size, colour,
 * length and text — because those are the only ones the ASS writer needs. The
 * per-user hash is skipped at this level too, so it never reaches memory.
 */
export function parseDanmakuSegment(buffer: Uint8Array, maxTextLength = 200): DanmakuItem[] {
  const decoder = new TextDecoder();
  const items: DanmakuItem[] = [];
  for (const entry of readFields(buffer)) {
    if (entry.field !== 1 || entry.bytes === undefined) continue;
    let progressMs = 0;
    let mode = 1;
    let fontSize = 25;
    let color = 16777215;
    let text = "";
    for (const field of readFields(entry.bytes)) {
      if (field.field === 2) progressMs = field.varint;
      else if (field.field === 3) mode = field.varint === 0 ? 1 : field.varint;
      else if (field.field === 4) fontSize = field.varint === 0 ? 25 : field.varint;
      else if (field.field === 5) color = field.varint;
      else if (field.field === 7 && field.bytes !== undefined) text = decoder.decode(field.bytes);
    }
    const clean = text.replace(/\s+/g, " ").trim();
    if (clean === "") continue;
    items.push({
      timeMs: progressMs,
      mode,
      fontSize,
      color,
      text: clean.slice(0, maxTextLength),
    });
  }
  return items;
}

export interface DanmakuStats {
  readonly total: number;
  readonly scrolling: number;
  readonly top: number;
  readonly bottom: number;
  readonly unsupported: number;
  readonly firstMs: number;
  readonly lastMs: number;
}

export function summarize(items: readonly DanmakuItem[]): DanmakuStats {
  let scrolling = 0;
  let top = 0;
  let bottom = 0;
  let unsupported = 0;
  let first = Number.POSITIVE_INFINITY;
  let last = 0;
  for (const item of items) {
    if (item.mode === 1 || item.mode === 2 || item.mode === 3) scrolling += 1;
    else if (item.mode === 4) bottom += 1;
    else if (item.mode === 5) top += 1;
    else unsupported += 1;
    first = Math.min(first, item.timeMs);
    last = Math.max(last, item.timeMs);
  }
  return {
    total: items.length,
    scrolling,
    top,
    bottom,
    unsupported,
    firstMs: Number.isFinite(first) ? first : 0,
    lastMs: last,
  };
}

export interface AssOptions {
  readonly width?: number;
  readonly height?: number;
  readonly fontName?: string;
  readonly scrollSeconds?: number;
}

function assTime(ms: number): string {
  const clamped = Math.max(0, Math.round(ms));
  const hours = Math.floor(clamped / 3_600_000);
  const minutes = Math.floor((clamped % 3_600_000) / 60_000);
  const seconds = Math.floor((clamped % 60_000) / 1000);
  const centiseconds = Math.floor((clamped % 1000) / 10);
  return `${hours}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}.${String(
    centiseconds,
  ).padStart(2, "0")}`;
}

/** Bilibili stores RGB as a decimal; ASS wants &HBBGGRR. */
function assColour(rgb: number): string {
  const red = (rgb >> 16) & 0xff;
  const green = (rgb >> 8) & 0xff;
  const blue = rgb & 0xff;
  const hex = (value: number): string => value.toString(16).padStart(2, "0").toUpperCase();
  return `&H${hex(blue)}${hex(green)}${hex(red)}&`;
}

function escapeAss(text: string): string {
  return text.replace(/\\/g, "\\\\").replace(/[{}]/g, "").replace(/\r?\n/g, "\\N");
}

/**
 * Render scrolling comments as `\move` and pinned ones with `\an` alignment.
 *
 * Width is estimated rather than measured — 1 em per CJK character, 0.55 em per
 * Latin — because the alternative is embedding a font metrics library. The
 * estimate only affects where a comment enters and leaves the frame, which is
 * cosmetic; timing, colour and text are exact.
 */
export function toAss(items: readonly DanmakuItem[], options: AssOptions = {}): string {
  const width = options.width ?? 1920;
  const height = options.height ?? 1080;
  const font = options.fontName ?? "Microsoft YaHei";
  const scrollMs = Math.round((options.scrollSeconds ?? 8) * 1000);

  const header = [
    "[Script Info]",
    "ScriptType: v4.00+",
    `PlayResX: ${width}`,
    `PlayResY: ${height}`,
    "WrapStyle: 2",
    "ScaledBorderAndShadow: yes",
    "",
    "[V4+ Styles]",
    "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, " +
      "Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, " +
      "Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
    `Style: Scroll,${font},48,&H00FFFFFF,&H00FFFFFF,&H00000000,&H64000000,0,0,0,0,100,100,0,0,1,2,1,7,0,0,0,1`,
    `Style: Top,${font},48,&H00FFFFFF,&H00FFFFFF,&H00000000,&H64000000,0,0,0,0,100,100,0,0,1,2,1,8,0,0,0,1`,
    `Style: Bottom,${font},48,&H00FFFFFF,&H00FFFFFF,&H00000000,&H64000000,0,0,0,0,100,100,0,0,1,2,1,2,0,0,0,1`,
    "",
    "[Events]",
    "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
  ];

  const lines: string[] = [];
  for (const item of items) {
    const start = item.timeMs;
    const text = escapeAss(item.text);
    if (item.mode === 1 || item.mode === 2 || item.mode === 3) {
      const emWidth = estimateWidth(item.text) * item.fontSize;
      const fromX = Math.round(width + emWidth / 2);
      const toX = Math.round(-emWidth / 2);
      lines.push(
        `Dialogue: 0,${assTime(start)},${assTime(start + scrollMs)},Scroll,,0,0,0,,` +
          `{\\move(${fromX},${Math.round(height * 0.5)},${toX},${Math.round(height * 0.5)})` +
          `\\fs${item.fontSize}\\c${assColour(item.color)}}${text}`,
      );
      continue;
    }
    const style = item.mode === 5 ? "Top" : "Bottom";
    lines.push(
      `Dialogue: 0,${assTime(start)},${assTime(start + 4000)},${style},,0,0,0,,` +
        `{\\fs${item.fontSize}\\c${assColour(item.color)}}${text}`,
    );
  }

  return [...header, ...lines].join("\n") + "\n";
}

function estimateWidth(text: string): number {
  let units = 0;
  for (const character of text) {
    units += /[\u3000-\u9fff\uff00-\uffef]/.test(character) ? 1 : 0.55;
  }
  return units;
}
