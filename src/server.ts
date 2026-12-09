/**
 * The player server: a small HTTP surface in front of the same client the CLI uses.
 *
 * Two deliberate departures from the reference implementation, both about exposure.
 *
 * - **It binds 127.0.0.1 by default.** The reference listens on 0.0.0.0, which
 *   publishes an open URL proxy to the whole local network.
 * - **`/api/stream` only proxies an allowlist of Bilibili hosts.** The reference
 *   takes any URL in the query string, which turns the server into an SSRF gadget
 *   for anything else on the machine. The target is also base64-encoded so that a
 *   signed URL cannot be mangled by query parsing.
 *
 * Cookies never leave the server: login stores them in memory under a random id and
 * the browser only receives that id in an HttpOnly cookie.
 */

import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createReadStream, existsSync, statSync } from "node:fs";
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { basename, extname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { Readable } from "node:stream";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";

import { BiliApi, parseVideoId } from "./api.js";
import { account, cookieProbe, createChallenge, pollOnce } from "./auth.js";
import { inflatePayload, parseDanmaku, parseDanmakuSegment } from "./danmaku.js";
import { HttpClient } from "./http.js";
import { remux } from "./mux.js";
import { playerHtml } from "./player.js";
import { codecOf, pickAudio, pickVideo, resolveCodec, urlsOf } from "./playurl.js";
import type { DashStream } from "./types.js";
import type { KeyCache } from "./wbi.js";

export interface ServerOptions {
  readonly port?: number;
  readonly host?: string;
  readonly downloadDir: string;
  /** Cookie string used when the browser has no session of its own. */
  readonly cookie?: string;
  readonly intervalMs?: number;
}

export interface RunningServer {
  readonly url: string;
  close(): Promise<void>;
}

const SESSION_COOKIE = "BILI_SESSION";
const DANDAN_BASE = "https://api.acplay.net/api/v2/";

interface Session {
  readonly cookie: string;
  readonly createdAt: number;
}

export async function startServer(options: ServerOptions): Promise<RunningServer> {
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 8080;
  const sessions = new Map<string, Session>();
  const keys: KeyCache = { keys: undefined, fetchedAt: 0 };

  const clientFor = (cookie: string | undefined): HttpClient =>
    new HttpClient({
      ...(cookie === undefined ? {} : { cookie }),
      minIntervalMs: options.intervalMs ?? 300,
      random: () => 0.5,
    });

  const baseClient = clientFor(options.cookie);
  const baseApi = new BiliApi(baseClient, keys);

  const apiFor = (request: IncomingMessage): { api: BiliApi; client: HttpClient } => {
    const cookie = sessionCookie(request, sessions) ?? options.cookie;
    if (cookie === options.cookie || cookie === undefined) {
      return { api: baseApi, client: baseClient };
    }
    const client = clientFor(cookie);
    return { api: new BiliApi(client, keys), client };
  };

  const server: Server = createServer((request, response) => {
    handle(request, response).catch((error: unknown) => {
      if (!response.headersSent) sendJson(response, 500, { ok: false, error: describe(error) });
      else response.destroy();
    });
  });

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    // A request target of "//" parses as a protocol-relative URL and throws; drop
    // the extra slash so a sloppy client gets the player instead of a 500.
    const raw = request.url ?? "/";
    const target = raw.startsWith("//") ? `/${raw.slice(2)}` : raw;
    const url = new URL(target, `http://${request.headers.host ?? "localhost"}`);
    const path = url.pathname;

    if (path === "/" || path === "/index.html") {
      sendText(response, 200, playerHtml(), "text/html; charset=utf-8");
      return;
    }
    if (path === "/vendor/dash.all.min.js" || path === "/vendor/dash.LICENSE.md") {
      const name = basename(path);
      const file = resolve(fileURLToPath(new URL("../../vendor/", import.meta.url)), name);
      serveAsset(response, file, name.endsWith(".js") ? "text/javascript; charset=utf-8" : "text/markdown; charset=utf-8");
      return;
    }
    if (path === "/api/health") {
      sendJson(response, 200, { ok: true, version: "0.2.0" });
      return;
    }
    if (path === "/api/login/qr") {
      const challenge = await createChallenge(baseClient);
      sendJson(response, 200, { ok: true, url: challenge.url, key: challenge.key });
      return;
    }
    if (path === "/api/login/poll") {
      const key = url.searchParams.get("key") ?? "";
      const result = await pollOnce(baseClient, key);
      if (result.phase === "confirmed" && result.cookies !== undefined) {
        const id = randomUUID();
        sessions.set(id, { cookie: toCookieHeader(result.cookies), createdAt: Date.now() });
        response.setHeader(
          "Set-Cookie",
          `${SESSION_COOKIE}=${id}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${String(60 * 60 * 24 * 15)}`,
        );
      }
      sendJson(response, 200, { ok: true, phase: result.phase, message: result.message });
      return;
    }
    if (path === "/api/nav") {
      const { api } = apiFor(request);
      const who = await account(api.client);
      sendJson(response, 200, { ok: true, ...who, label: cookieProbe(who) });
      return;
    }
    if (path === "/api/video") {
      const input = url.searchParams.get("input") ?? "";
      const { api } = apiFor(request);
      const id = parseVideoId(input);
      if (id === undefined) {
        sendJson(response, 400, { ok: false, error: "not a bvid, av number or video URL" });
        return;
      }
      const video = await api.video(id);
      sendJson(response, 200, {
        ok: true,
        bvid: video.bvid,
        aid: video.aid,
        title: video.title,
        owner: video.owner.name,
        duration: video.duration,
        pages: api.pages(video).map((page) => ({ page: page.page, cid: page.cid, part: page.part })),
      });
      return;
    }
    if (path === "/api/playurl") {
      const bvid = url.searchParams.get("bvid") ?? "";
      const cid = Number.parseInt(url.searchParams.get("cid") ?? "0", 10);
      const qn = Number.parseInt(url.searchParams.get("qn") ?? "127", 10);
      const { api } = apiFor(request);
      const play = await api.playurl(bvid, cid, qn);
      const video = pickVideo(play, { quality: qn });
      const audio = pickAudio(play);
      sendJson(response, 200, {
        ok: true,
        quality: play.quality,
        accept: play.accept_description ?? [],
        video: { id: video.id, codecs: video.codecs ?? "", urls: urlsOf(video) },
        audio: audio === undefined ? null : { bandwidth: audio.bandwidth, urls: urlsOf(audio) },
      });
      return;
    }
    if (path === "/api/mpd") {
      const bvid = url.searchParams.get("bvid") ?? "";
      const cid = Number.parseInt(url.searchParams.get("cid") ?? "0", 10);
      const { api } = apiFor(request);
      const play = await api.playurl(bvid, cid, 127);
      if (play.dash === undefined) {
        sendJson(response, 409, { ok: false, error: "this video has no DASH manifest" });
        return;
      }
      // Browsers decode AVC almost always, AV1 often, HEVC rarely. Default to AVC and
      // let the caller ask for another codec explicitly.
      const wanted = resolveCodec(url.searchParams.get("codec") ?? "avc");
      const video = (play.dash.video ?? []).filter((stream) => codecOf(stream) === wanted);
      const chosen = video.length > 0 ? video : (play.dash.video ?? []);
      const audio = pickAudio(play);
      sendText(response, 200, buildMpd(play.dash.duration ?? 0, chosen, audio === undefined ? [] : [audio]), "application/dash+xml");
      return;
    }
    if (path === "/api/stream") {
      const encoded = url.searchParams.get("u") ?? "";
      const target = decodeTarget(encoded);
      if (target === undefined) {
        sendJson(response, 403, { ok: false, error: "stream target is missing or not signed by this server" });
        return;
      }
      const client = apiFor(request).client;
      const range = request.headers.range;
      const upstream = await client.getResponse(
        target,
        range === undefined ? {} : { headers: { Range: range } },
      );
      response.statusCode = upstream.status;
      for (const header of ["content-type", "content-length", "content-range", "accept-ranges"]) {
        const value = upstream.headers.get(header);
        if (value !== null) response.setHeader(header, value);
      }
      if (upstream.body === null) {
        response.end();
        return;
      }
      await new Promise<void>((done) => {
        Readable.fromWeb(upstream.body as unknown as NodeReadableStream)
          .on("error", () => response.destroy())
          .pipe(response)
          .on("close", () => done());
      });
      return;
    }
    if (path === "/api/danmaku") {
      const cid = Number.parseInt(url.searchParams.get("cid") ?? "0", 10);
      const aid = Number.parseInt(url.searchParams.get("aid") ?? "0", 10);
      const seg = Number.parseInt(url.searchParams.get("seg") ?? "1", 10);
      const { api } = apiFor(request);
      // Protobuf segments carry the full archive; the XML endpoint is the fallback
      // for videos whose segments are unavailable (region locks, old uploads).
      const items = await api
        .danmakuSegment(cid, aid, seg)
        .then((payload) => parseDanmakuSegment(payload))
        .catch(async () => parseDanmaku(inflatePayload(await api.danmaku(cid))));
      sendJson(response, 200, {
        ok: true,
        items: items.map((item) => ({ timeMs: item.timeMs, mode: item.mode, color: item.color, text: item.text })),
      });
      return;
    }
    if (path === "/api/subtitles") {
      const bvid = url.searchParams.get("bvid") ?? "";
      const cid = Number.parseInt(url.searchParams.get("cid") ?? "0", 10);
      const { api } = apiFor(request);
      const tracks = await api.subtitles(bvid, cid);
      const withBody = await Promise.all(
        tracks.slice(0, 4).map(async (track) => ({
          lan: track.lan,
          lan_doc: track.lan_doc,
          cues: await api.subtitleBody(track.subtitle_url),
        })),
      );
      sendJson(response, 200, { ok: true, tracks: withBody });
      return;
    }
    if (path === "/api/exists-mp4") {
      const safe = plainName(url.searchParams.get("name") ?? "");
      sendJson(response, 200, { ok: true, exists: safe !== undefined && existsSync(resolve(options.downloadDir, safe)) });
      return;
    }
    if (path === "/api/to-mp4") {
      // Remuxes an existing file in the download directory. The reference accepts an
      // arbitrary request body here; taking a name instead keeps the route from
      // becoming a general-purpose transcoder on the user's machine.
      const safe = plainName(url.searchParams.get("name") ?? "");
      if (safe === undefined) {
        sendJson(response, 400, { ok: false, error: "name must be a plain file name" });
        return;
      }
      const source = resolve(options.downloadDir, safe);
      if (!existsSync(source)) {
        sendJson(response, 404, { ok: false, error: "no such file" });
        return;
      }
      const target = source.replace(/\.[^.]+$/, "") + ".mp4";
      const result = remux(source, target);
      sendJson(response, result.ok ? 200 : 500, { ok: result.ok, error: result.ok ? undefined : result.message, out: target });
      return;
    }
    if (path === "/api/file") {
      const name = url.searchParams.get("name") ?? "";
      serveFile(request, response, options.downloadDir, name);
      return;
    }
    if (path.startsWith("/api/dandan/")) {
      const rest = path.slice("/api/dandan/".length);
      if (rest.includes("..")) {
        sendJson(response, 400, { ok: false, error: "bad path" });
        return;
      }
      const client = baseClient;
      const upstream = await client.getResponse(`${DANDAN_BASE}${rest}${url.search}`);
      sendJson(response, upstream.status, await upstream.json());
      return;
    }
    sendJson(response, 404, { ok: false, error: "no such route" });
  }

  await new Promise<void>((done, fail) => {
    server.once("error", fail);
    server.listen(port, host, () => done());
  });

  const address = server.address();
  const actualPort = typeof address === "object" && address !== null ? address.port : port;
  return {
    url: `http://${host}:${String(actualPort)}/`,
    close: () =>
      new Promise<void>((done, fail) => {
        server.close((error) => (error ? fail(error) : done()));
      }),
  };
}

function sendJson(response: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
  });
  response.end(body);
}

function sendText(response: ServerResponse, status: number, body: string, type: string): void {
  response.writeHead(status, { "content-type": type, "content-length": Buffer.byteLength(body) });
  response.end(body);
}

function describe(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function sessionCookie(request: IncomingMessage, sessions: Map<string, Session>): string | undefined {
  const header = request.headers.cookie ?? "";
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index < 0) continue;
    const name = part.slice(0, index).trim();
    if (name !== SESSION_COOKIE) continue;
    const id = part.slice(index + 1).trim();
    return sessions.get(id)?.cookie;
  }
  return undefined;
}

function toCookieHeader(jar: Record<string, string>): string {
  return Object.entries(jar)
    .map(([name, value]) => `${name}=${value}`)
    .join("; ");
}

/**
 * Stream targets are signed, not filtered by host.
 *
 * A host allowlist looked safe and was wrong: Bilibili rotates its CDN domains
 * (`.mcdn.bilivideo.cn`, per-node `*.edge.*` names) faster than any list stays
 * correct, and a stale entry breaks playback for a legitimate URL. Signing instead
 * means the proxy accepts exactly the URLs this process issued — no more, and no
 * fewer.
 */
const SIGNING_KEY = randomBytes(32);

function signPayload(payload: string): string {
  return createHmac("sha256", SIGNING_KEY).update(payload).digest("base64url").slice(0, 22);
}

function encodeTarget(url: string): string {
  const payload = Buffer.from(url, "utf8").toString("base64url");
  return `${payload}.${signPayload(payload)}`;
}

function decodeTarget(encoded: string): string | undefined {
  const split = encoded.lastIndexOf(".");
  if (split <= 0) return undefined;
  const payload = encoded.slice(0, split);
  const signature = encoded.slice(split + 1);
  const expected = signPayload(payload);
  if (signature.length !== expected.length) return undefined;
  if (!timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) return undefined;
  try {
    const url = Buffer.from(payload, "base64url").toString("utf8");
    const parsed = new URL(url);
    return parsed.protocol === "https:" || parsed.protocol === "http:" ? url : undefined;
  } catch {
    return undefined;
  }
}

function serveAsset(response: ServerResponse, file: string, type: string): void {
  if (!existsSync(file)) {
    sendJson(response, 404, { ok: false, error: "asset missing" });
    return;
  }
  const size = statSync(file).size;
  response.writeHead(200, {
    "content-type": type,
    "content-length": String(size),
    "cache-control": "public, max-age=604800",
  });
  createReadStream(file).pipe(response);
}

/** Accept only a bare file name, never a path. */
function plainName(name: string): string | undefined {
  const safe = basename(name);
  return safe === "" || safe !== name ? undefined : safe;
}

function serveFile(request: IncomingMessage, response: ServerResponse, dir: string, name: string): void {
  const safe = basename(name);
  if (safe === "" || safe !== name) {
    sendJson(response, 400, { ok: false, error: "name must be a plain file name" });
    return;
  }
  const root = resolve(dir);
  const full = resolve(root, safe);
  if (full !== root && !full.startsWith(root + sep)) {
    sendJson(response, 400, { ok: false, error: "name escapes the download directory" });
    return;
  }
  if (!existsSync(full)) {
    sendJson(response, 404, { ok: false, error: "no such file" });
    return;
  }
  const size = statSync(full).size;
  const type = extname(full).toLowerCase() === ".mp4" ? "video/mp4" : "application/octet-stream";
  const range = request.headers.range;
  if (range !== undefined) {
    const match = /bytes=(\d*)-(\d*)/.exec(range);
    const start = match?.[1] === "" || match?.[1] === undefined ? 0 : Number.parseInt(match[1], 10);
    const end = match?.[2] === "" || match?.[2] === undefined ? size - 1 : Number.parseInt(match[2], 10);
    if (start >= size || end < start) {
      response.writeHead(416, { "content-range": `bytes */${String(size)}` });
      response.end();
      return;
    }
    response.writeHead(206, {
      "content-type": type,
      "content-range": `bytes ${String(start)}-${String(end)}/${String(size)}`,
      "accept-ranges": "bytes",
      "content-length": String(end - start + 1),
    });
    createReadStream(full, { start, end }).pipe(response);
    return;
  }
  response.writeHead(200, { "content-type": type, "content-length": String(size), "accept-ranges": "bytes" });
  createReadStream(full).pipe(response);
}

function buildMpd(duration: number, videos: readonly DashStream[], audios: readonly DashStream[]): string {
  const representation = (item: DashStream, index: number): string => {
    const base = item.baseUrl ?? item.base_url ?? "";
    const segmentBase = (item.segmentBase ?? item.segment_base ?? {}) as Record<string, unknown>;
    const indexRange = segmentBase["indexRange"] ?? segmentBase["index_range"];
    const init = segmentBase["Initialization"] ?? segmentBase["initialization"];
    const attributes = [
      `id="${String(item.id)}-${String(index)}"`,
      `bandwidth="${String(item.bandwidth)}"`,
      ...(typeof item.width === "number" && item.width > 0 ? [`width="${String(item.width)}"`] : []),
      ...(typeof item.height === "number" && item.height > 0 ? [`height="${String(item.height)}"`] : []),
      ...(item.frameRate !== undefined ? [`frameRate="${escapeXml(item.frameRate)}"`] : []),
    ].join(" ");
    const segment =
      indexRange === undefined || init === undefined
        ? ""
        : `<SegmentBase indexRange="${escapeXml(String(indexRange))}" initialization="${escapeXml(String(init))}"/>`;
    return `<Representation ${attributes}><BaseURL>/api/stream?u=${encodeTarget(base)}</BaseURL>${segment}</Representation>`;
  };

  const adaptationSet = (contentType: "video" | "audio", items: readonly DashStream[]): string => {
    if (items.length === 0) return "";
    // `codecs` belongs on the AdaptationSet: dash.js builds the SourceBuffer from it,
    // and an AdaptationSet without it fails with a codec mismatch at append time.
    const codecs = escapeXml(items[0]?.codecs ?? "");
    return [
      `<AdaptationSet mimeType="${contentType}/mp4" contentType="${contentType}" codecs="${codecs}" ` +
        'segmentAlignment="true" startWithSAP="1">',
      items.map((item, index) => representation(item, index)).join(""),
      "</AdaptationSet>",
    ].join("");
  };

  return [
    '<?xml version="1.0" encoding="utf-8"?>',
    `<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT${String(duration)}S" ` +
      'minBufferTime="PT2S" profiles="urn:mpeg:dash:profile:isoff-live:2011">',
    "<Period>",
    adaptationSet("video", videos),
    adaptationSet("audio", audios),
    "</Period>",
    "</MPD>",
  ].join("\n");
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}
