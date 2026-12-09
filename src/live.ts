/**
 * Live rooms.
 *
 * A live stream is the opposite of a video: there is no length, no DASH manifest,
 * and no natural end. Bilibili's room API answers with a URL that redirects, and the
 * final resource is **either** an FLV byte stream (`platform=web`) **or** an HLS
 * playlist (`platform=h5`) — the same request can land on either depending on the
 * node. So the recorder branches on the response content type instead of assuming:
 *
 * - `x-flv` / `octet-stream`: append the endless body to a `.flv` file;
 * - `mpegurl`: follow the sliding playlist and append each new segment to a `.ts`
 *   file. MPEG-TS is self-delimiting, so concatenation is a valid container and no
 *   muxer is required — which is the only reason this works without ffmpeg.
 *
 * An fMP4 stream is refused rather than written, because concatenating it would
 * produce a file that opens and then plays broken.
 */

import { mkdir, open } from "node:fs/promises";
import { dirname } from "node:path";
import { Readable } from "node:stream";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";

import type { BiliApi } from "./api.js";
import type { HttpClient } from "./http.js";

const LIVE_API = "https://api.live.bilibili.com";

export interface RoomInfo {
  readonly roomId: number;
  readonly shortId: number;
  readonly uid: number;
  readonly liveStatus: number;
  readonly title: string;
}

export interface LiveQuality {
  readonly qn: number;
  readonly desc: string;
}

export interface LiveStream {
  readonly url: string;
  readonly currentQn: number;
  readonly qualities: readonly LiveQuality[];
}

export async function roomInfo(api: BiliApi, roomId: number): Promise<RoomInfo> {
  const data = await api.absolute<{
    room_id?: number;
    short_id?: number;
    uid?: number;
    live_status?: number;
    title?: string;
  }>(`${LIVE_API}/room/v1/Room/room_init?id=${String(roomId)}`);
  if (data?.room_id === undefined) throw new Error(`room ${String(roomId)} not found`);
  return {
    roomId: data.room_id,
    shortId: data.short_id ?? 0,
    uid: data.uid ?? 0,
    liveStatus: data.live_status ?? 0,
    title: data.title ?? `room ${String(roomId)}`,
  };
}

export async function liveStream(api: BiliApi, roomId: number, qn = 10_000): Promise<LiveStream> {
  // `web` is preferred because it can hand back a directly appendable FLV; the
  // recorder still handles an HLS answer, so this is a preference, not an assumption.
  const query = `cid=${String(roomId)}&platform=web&qn=${String(qn)}`;
  const data = await api.absolute<{
    current_qn?: number;
    quality_description?: Array<{ qn?: number; desc?: string }>;
    durl?: Array<{ url?: string }>;
  }>(`${LIVE_API}/room/v1/Room/playUrl?${query}`);

  const url = data?.durl?.[0]?.url;
  if (url === undefined) throw new Error("the room returned no stream URL (is it offline?)");
  return {
    url,
    currentQn: data.current_qn ?? qn,
    qualities: (data.quality_description ?? [])
      .filter((item): item is { qn: number; desc: string } => typeof item.qn === "number")
      .map((item) => ({ qn: item.qn, desc: item.desc ?? String(item.qn) })),
  };
}

export interface RecordOptions {
  readonly signal?: AbortSignal;
  readonly onBytes?: (total: number) => void;
  /** Stop after this many bytes; used by tests and previews. */
  readonly maxBytes?: number;
  /** Stop after this many seconds of wall clock; used by tests. */
  readonly maxSeconds?: number;
}

export interface RecordResult {
  readonly path: string;
  readonly bytes: number;
  readonly segments: number;
  readonly container: "flv" | "ts";
  readonly stoppedBy: "signal" | "limit" | "ended";
}

export interface HlsSegment {
  readonly sequence: number;
  readonly uri: string;
  readonly duration: number;
}

export interface Playlist {
  readonly master: boolean;
  readonly variants: readonly string[];
  readonly segments: readonly HlsSegment[];
  readonly targetDuration: number;
}

/**
 * Parse an HLS playlist.
 *
 * A live playlist slides: the list changes every few seconds and entries drop off
 * the front. `EXT-X-MEDIA-SEQUENCE` gives the index of the first listed segment,
 * which is the only reliable way to tell new segments from ones already written.
 */
export function parsePlaylist(text: string, baseUrl: string): Playlist {
  const lines = text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
  if (lines[0] !== "#EXTM3U") throw new Error("not an HLS playlist");

  const variants: string[] = [];
  const segments: HlsSegment[] = [];
  let sequence = 0;
  let targetDuration = 4;
  let pendingDuration = 0;

  for (const line of lines) {
    if (line.startsWith("#EXT-X-MEDIA-SEQUENCE:")) {
      sequence = Number.parseInt(line.slice("#EXT-X-MEDIA-SEQUENCE:".length), 10) || 0;
      continue;
    }
    if (line.startsWith("#EXT-X-TARGETDURATION:")) {
      targetDuration = Number.parseInt(line.slice("#EXT-X-TARGETDURATION:".length), 10) || 4;
      continue;
    }
    if (line.startsWith("#EXTINF:")) {
      pendingDuration = Number.parseFloat(line.slice("#EXTINF:".length)) || 0;
      continue;
    }
    if (line.startsWith("#")) continue;

    const absolute = new URL(line, baseUrl).toString();
    if (pendingDuration > 0 || segments.length > 0) {
      segments.push({ sequence, uri: absolute, duration: pendingDuration });
      sequence += 1;
      pendingDuration = 0;
      continue;
    }
    variants.push(absolute);
  }

  return { master: variants.length > 0 && segments.length === 0, variants, segments, targetDuration };
}

const sleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((done) => {
    const timer = setTimeout(done, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        done();
      },
      { once: true },
    );
  });

function isPlaylistType(type: string): boolean {
  const lower = type.toLowerCase();
  return lower.includes("mpegurl") || lower.includes("m3u8");
}

/** Record a live room: dispatch on the content type the CDN actually returns. */
export async function record(
  client: HttpClient,
  url: string,
  destBase: string,
  options: RecordOptions = {},
): Promise<RecordResult> {
  const response = await client.getResponse(
    url,
    options.signal === undefined ? {} : { signal: options.signal },
  );
  const type = response.headers.get("content-type") ?? "";

  if (isPlaylistType(type)) {
    const text = await response.text();
    const finalUrl = response.url === "" ? url : response.url;
    return recordHls(client, text, finalUrl, destBase, options);
  }
  return recordFlv(response, destBase, options);
}

async function recordFlv(
  response: Response,
  destBase: string,
  options: RecordOptions,
): Promise<RecordResult> {
  const path = `${destBase}.flv`;
  await mkdir(dirname(path), { recursive: true });
  const body = response.body;
  if (body === null) throw new Error("the stream returned an empty body");

  const out = await open(path, "w");
  let written = 0;
  let stoppedBy: RecordResult["stoppedBy"] = "ended";
  const started = Date.now();

  try {
    for await (const chunk of Readable.fromWeb(body as unknown as NodeReadableStream)) {
      if (options.signal?.aborted === true) {
        stoppedBy = "signal";
        break;
      }
      if (options.maxBytes !== undefined && written >= options.maxBytes) {
        stoppedBy = "limit";
        break;
      }
      if (options.maxSeconds !== undefined && Date.now() - started >= options.maxSeconds * 1000) {
        stoppedBy = "limit";
        break;
      }
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
      await out.write(buffer);
      written += buffer.length;
      options.onBytes?.(written);
    }
  } catch (error) {
    // An abort while a chunk is in flight surfaces here; that is a normal stop.
    if (options.signal?.aborted === true) stoppedBy = "signal";
    else throw error;
  } finally {
    await body.cancel().catch(() => undefined);
    await out.close();
  }

  return { path, bytes: written, segments: 1, container: "flv", stoppedBy };
}

async function recordHls(
  client: HttpClient,
  firstText: string,
  firstUrl: string,
  destBase: string,
  options: RecordOptions,
): Promise<RecordResult> {
  let playlist = parsePlaylist(firstText, firstUrl);
  let url = firstUrl;

  if (playlist.master) {
    const variant = playlist.variants[0];
    if (variant === undefined) throw new Error("the master playlist listed no variants");
    const media = await load(client, variant, options);
    url = media.url;
    playlist = parsePlaylist(media.text, url);
  }
  if (playlist.segments.some((segment) => segment.uri.includes(".m4s"))) {
    throw new Error("this stream serves fMP4 segments; remuxing them needs ffmpeg");
  }

  const path = `${destBase}.ts`;
  await mkdir(dirname(path), { recursive: true });
  const out = await open(path, "w");
  const seen = new Set<number>();
  let written = 0;
  let count = 0;
  let stoppedBy: RecordResult["stoppedBy"] = "ended";
  const started = Date.now();

  try {
    for (;;) {
      if (options.signal?.aborted === true) {
        stoppedBy = "signal";
        break;
      }
      if (options.maxBytes !== undefined && written >= options.maxBytes) {
        stoppedBy = "limit";
        break;
      }
      if (options.maxSeconds !== undefined && Date.now() - started >= options.maxSeconds * 1000) {
        stoppedBy = "limit";
        break;
      }

      for (const segment of playlist.segments) {
        if (seen.has(segment.sequence)) continue;
        const bytes = await client.getBytes(
          segment.uri,
          options.signal === undefined ? {} : { signal: options.signal },
        );
        await out.write(bytes);
        seen.add(segment.sequence);
        written += bytes.length;
        count += 1;
        options.onBytes?.(written);
      }

      await sleep(Math.max(1000, (playlist.targetDuration * 1000) / 2), options.signal);
      const next = await load(client, url, options);
      playlist = parsePlaylist(next.text, url);
    }
  } finally {
    await out.close();
  }

  return { path, bytes: written, segments: count, container: "ts", stoppedBy };
}

async function load(
  client: HttpClient,
  target: string,
  options: RecordOptions,
): Promise<{ text: string; url: string }> {
  const response = await client.getResponse(
    target,
    options.signal === undefined ? {} : { signal: options.signal },
  );
  return { text: await response.text(), url: response.url === "" ? target : response.url };
}
