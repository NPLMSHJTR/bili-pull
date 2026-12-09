#!/usr/bin/env node
/**
 * Command line surface.
 *
 * Four verbs, no configuration files: `info`, `download`, `danmaku`, `subtitle`.
 * Everything that can fail is reported with the API's own code and the hint that
 * `errors.ts` attached to it, because "code -403" alone tells a user nothing.
 */

import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

import { BiliApi, parseVideoId } from "./api.js";
import type { VideoId } from "./api.js";
import { download } from "./download.js";
import type { Progress } from "./download.js";
import { describeError } from "./errors.js";
import { bar, humanBytes, humanDuration, safeFileName, table } from "./format.js";
import { HttpClient } from "./http.js";
import type { KeyCache } from "./wbi.js";
import { inflatePayload, parseDanmaku, parseDanmakuSegment, summarize, toAss } from "./danmaku.js";
import type { DanmakuItem } from "./danmaku.js";
import { ffmpegVersion, manualCommand, mux } from "./mux.js";
import { availability, labelFor, pickAudio, pickVideo, urlsOf } from "./playurl.js";
import { toSrt } from "./subtitle.js";

const VERSION = "0.1.0";

interface ParsedArgs {
  readonly command: string;
  readonly target: string | undefined;
  readonly flags: Map<string, string>;
  readonly switches: Set<string>;
}

const FLAGS = new Set([
  "cookie",
  "interval",
  "out",
  "quality",
  "codec",
  "page",
  "jobs",
  "chunk",
  "max-bytes",
  "lang",
]);

const SWITCHES = new Set([
  "json",
  "verbose",
  "all-pages",
  "no-mux",
  "audio-only",
  "xml",
  "help",
  "version",
]);

function parseArgs(argv: readonly string[]): ParsedArgs {
  const flags = new Map<string, string>();
  const switches = new Set<string>();
  const positional: string[] = [];

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === undefined) continue;
    if (token === "-h") {
      switches.add("help");
      continue;
    }
    if (token === "-v") {
      switches.add("version");
      continue;
    }
    if (!token.startsWith("--")) {
      positional.push(token);
      continue;
    }
    const body = token.slice(2);
    const equals = body.indexOf("=");
    if (equals >= 0) {
      flags.set(body.slice(0, equals), body.slice(equals + 1));
      continue;
    }
    if (SWITCHES.has(body)) {
      switches.add(body);
      continue;
    }
    if (FLAGS.has(body)) {
      const value = argv[index + 1];
      if (value === undefined) throw new Error(`--${body} needs a value`);
      flags.set(body, value);
      index += 1;
      continue;
    }
    throw new Error(`unknown option --${body}`);
  }

  const command = positional[0] ?? "help";
  return { command, target: positional[1], flags, switches };
}

function help(): string {
  return [
    `bili-pull ${VERSION}`,
    "",
    "Usage: bili-pull <command> [bvid|url] [options]",
    "",
    "Commands",
    "  info       show metadata, pages and available tracks",
    "  download   fetch video and audio, optionally mux to mp4",
    "  danmaku    fetch bullet comments and write an .ass file",
    "  subtitle   fetch subtitle tracks and write an .srt file",
    "  wbi        verify the WBI signature against a signed-only endpoint",
    "",
    "Options",
    "  --quality <1080p|720p|80|...>  quality ceiling (default 1080p)",
    "  --codec <avc|hevc|av1>         codec preference (default avc)",
    "  --page <n>                     which page of a multi-part upload",
    "  --all-pages                    download every page",
    "  --out <dir>                    output directory (default ./downloads)",
    "  --audio-only                   skip the video track",
    "  --jobs <n>                     parallel byte ranges (default 4)",
    "  --chunk <mib>                  range size in MiB (default 4)",
    "  --max-bytes <n>                stop after n bytes (preview/testing)",
    "  --xml                          use the capped XML danmaku endpoint (1 request)",
    "  --no-mux                       keep video and audio separate",
    "  --cookie <cookie>              account cookie; BILI_COOKIE also works",
    "  --interval <ms>                minimum spacing between requests (default 400)",
    "  --json                         machine-readable output for info",
    "  --verbose                      log retries and cache events",
  ].join("\n");
}

function makeClient(parsed: ParsedArgs): HttpClient {
  const cookie = parsed.flags.get("cookie") ?? process.env["BILI_COOKIE"];
  const interval = Number.parseInt(parsed.flags.get("interval") ?? "400", 10);
  const verbose = parsed.switches.has("verbose");
  return new HttpClient({
    ...(cookie === undefined ? {} : { cookie }),
    minIntervalMs: Number.isFinite(interval) && interval >= 0 ? interval : 400,
    ...(verbose
      ? {
          onRetry: (info) => {
            process.stderr.write(`retry ${info.attempt} in ${info.delayMs}ms: ${info.reason}\n`);
          },
        }
      : {}),
  });
}

async function resolveTarget(client: HttpClient, input: string): Promise<VideoId> {
  const direct = parseVideoId(input);
  if (direct !== undefined) return direct;
  if (!/^https?:\/\//i.test(input)) throw new Error(`not a BV id, av number or URL: ${input}`);
  // Short links (b23.tv) only reveal the id after the redirect; read the final URL.
  const response = await client.getResponse(input);
  await response.body?.cancel().catch(() => undefined);
  const fromRedirect = parseVideoId(response.url);
  if (fromRedirect === undefined) throw new Error(`redirect did not contain a video id: ${response.url}`);
  return fromRedirect;
}

function progressPrinter(label: string): (progress: Progress) => void {
  let lastAt = 0;
  let width = 0;
  return (progress) => {
    const now = Date.now();
    if (now - lastAt < 250 && progress.ratio < 1) return;
    lastAt = now;
    const line =
      `${label} [${bar(progress.ratio)}] ${(progress.ratio * 100).toFixed(1)}% ` +
      `${humanBytes(progress.received)} / ${humanBytes(progress.total)} ` +
      `(${progress.chunksDone}/${progress.chunksTotal} ranges)`;
    width = Math.max(width, line.length);
    process.stderr.write(`\r${line.padEnd(width)}`);
    if (progress.ratio >= 1) process.stderr.write("\n");
  };
}

async function commandInfo(api: BiliApi, client: HttpClient, parsed: ParsedArgs): Promise<number> {
  if (parsed.target === undefined) throw new Error("info needs a bvid, av number or URL");
  const id = await resolveTarget(client, parsed.target);
  const video = await api.video(id);
  const pages = api.pages(video);

  if (parsed.switches.has("json")) {
    process.stdout.write(
      `${JSON.stringify(
        {
          bvid: video.bvid,
          aid: video.aid,
          title: video.title,
          owner: video.owner.name,
          duration: video.duration,
          pages: pages.map((page) => ({ page: page.page, cid: page.cid, part: page.part })),
          stat: video.stat,
        },
        null,
        2,
      )}\n`,
    );
    return 0;
  }

  const engagement = video.stat.view > 0 ? (video.stat.like / video.stat.view) * 100 : 0;
  const lines = [
    `${video.title}`,
    `  ${video.bvid}  av${video.aid}  ${video.owner.name}`,
    `  ${humanDuration(video.duration)}  ${video.stat.view.toLocaleString("en-US")} views  ` +
      `${engagement.toFixed(2)}% like rate`,
    `  ${video.stat.danmaku.toLocaleString("en-US")} danmaku  ${video.stat.reply.toLocaleString("en-US")} replies`,
  ];
  if (pages.length > 1) {
    lines.push("", `  pages (${pages.length})`);
    for (const page of pages.slice(0, 12)) {
      lines.push(`    P${page.page}  ${humanDuration(page.duration)}  ${page.part}`);
    }
    if (pages.length > 12) lines.push(`    ... and ${pages.length - 12} more`);
  }
  process.stdout.write(`${lines.join("\n")}\n`);

  const play = await api.playurl(video.bvid, pages[0]?.cid ?? video.cid);
  const tracks = availability(play);
  if (tracks.length > 0) {
    process.stdout.write("\n  video tracks\n");
    const rows = [["quality", "id", "codecs", "height"]];
    for (const track of tracks) {
      rows.push([track.label, String(track.qualityId), track.codecs.join("+"), track.heights.join("/")]);
    }
    process.stdout.write(`${table(rows, ["l", "r", "l", "r"])
      .split("\n")
      .map((line) => `    ${line}`)
      .join("\n")}\n`);
  }
  const audio = play.dash?.audio ?? [];
  if (audio.length > 0) {
    const best = audio.reduce((a, b) => (b.bandwidth > a.bandwidth ? b : a));
    process.stdout.write(`\n  audio: ${audio.length} tracks, best ${(best.bandwidth / 1000).toFixed(0)} kbps\n`);
  }
  return 0;
}

async function commandDownload(api: BiliApi, client: HttpClient, parsed: ParsedArgs): Promise<number> {
  if (parsed.target === undefined) throw new Error("download needs a bvid, av number or URL");
  const id = await resolveTarget(client, parsed.target);
  const video = await api.video(id);
  const pages = api.pages(video);
  const outDir = resolve(parsed.flags.get("out") ?? "downloads");
  await mkdir(outDir, { recursive: true });

  const wanted = parsed.flags.get("page");
  const selected = parsed.switches.has("all-pages")
    ? pages
    : pages.filter((page) => page.page === (wanted === undefined ? 1 : Number.parseInt(wanted, 10)));
  if (selected.length === 0) throw new Error(`no page ${String(wanted)} in this video`);

  const jobs = Number.parseInt(parsed.flags.get("jobs") ?? "4", 10);
  const chunkMiB = Number.parseFloat(parsed.flags.get("chunk") ?? "4");
  const maxBytesRaw = parsed.flags.get("max-bytes");
  const maxBytes = maxBytesRaw === undefined ? undefined : Number.parseInt(maxBytesRaw, 10);
  const audioOnly = parsed.switches.has("audio-only");

  let totalBytes = 0;
  for (const page of selected) {
    const play = await api.playurl(video.bvid, page.cid, 127);
    const base = safeFileName(video.title) + (pages.length > 1 ? `_P${page.page}` : "");

    if (!audioOnly) {
      const stream = pickVideo(play, {
        quality: parsed.flags.get("quality"),
        codec: parsed.flags.get("codec"),
      });
      const target = join(outDir, `${base}.m4s`);
      const result = await download({
        client,
        urls: urlsOf(stream),
        dest: target,
        jobs: Number.isFinite(jobs) ? jobs : 4,
        chunkSize: Math.round((Number.isFinite(chunkMiB) ? chunkMiB : 4) * 1024 * 1024),
        ...(maxBytes === undefined ? {} : { maxBytes }),
        onProgress: progressPrinter(`${labelFor(stream.id)} video`),
      });
      totalBytes += result.bytes;
      process.stdout.write(
        `  ${target}  ${humanBytes(result.bytes)}  ${result.chunks} range(s)` +
          `${result.resumedBytes > 0 ? `, ${humanBytes(result.resumedBytes)} resumed` : ""}\n`,
      );
    }

    const audioStream = pickAudio(play);
    if (audioStream !== undefined) {
      const target = join(outDir, `${base}.m4a`);
      const result = await download({
        client,
        urls: urlsOf(audioStream),
        dest: target,
        jobs: Number.isFinite(jobs) ? jobs : 4,
        chunkSize: Math.round((Number.isFinite(chunkMiB) ? chunkMiB : 4) * 1024 * 1024),
        ...(maxBytes === undefined ? {} : { maxBytes }),
        onProgress: progressPrinter("audio"),
      });
      totalBytes += result.bytes;
      process.stdout.write(`  ${target}  ${humanBytes(result.bytes)}\n`);
    }

    if (!audioOnly && !parsed.switches.has("no-mux")) {
      const videoPath = join(outDir, `${base}.m4s`);
      const audioPath = join(outDir, `${base}.m4a`);
      if (!existsSync(videoPath) || !existsSync(audioPath)) {
        continue;
      }
      if (ffmpegVersion() !== undefined) {
        const output = join(outDir, `${base}.mp4`);
        const result = mux(videoPath, audioPath, output);
        process.stdout.write(result.ok ? `  muxed ${output}\n` : `  mux failed: ${result.message}\n`);
      } else {
        process.stdout.write(`  no ffmpeg found; merge later with:\n    ${manualCommand(videoPath, audioPath, join(outDir, `${base}.mp4`))}\n`);
      }
    }
  }
  process.stdout.write(`done, ${humanBytes(totalBytes)} written\n`);
  return 0;
}

async function commandDanmaku(api: BiliApi, client: HttpClient, parsed: ParsedArgs): Promise<number> {
  if (parsed.target === undefined) throw new Error("danmaku needs a bvid, av number or URL");
  const id = await resolveTarget(client, parsed.target);
  const video = await api.video(id);
  const page = Number.parseInt(parsed.flags.get("page") ?? "1", 10);
  const pageRef = api.pages(video).find((candidate) => candidate.page === page);
  const cid = pageRef?.cid ?? video.cid;

  let items: DanmakuItem[];
  if (parsed.switches.has("xml")) {
    // One request, but the XML endpoint returns a capped sample (1200 here).
    items = parseDanmaku(inflatePayload(await api.danmaku(cid)));
  } else {
    // Six-minute segments: the whole archive, one request per segment.
    const segments = Math.min(50, Math.max(1, Math.ceil(video.duration / 360)));
    items = [];
    for (let index = 1; index <= segments; index += 1) {
      const payload = await api.danmakuSegment(cid, video.aid, index);
      items.push(...parseDanmakuSegment(payload));
      process.stderr.write(`\rsegment ${String(index)}/${String(segments)}: ${String(items.length)} comments`);
    }
    process.stderr.write("\n");
    items.sort((left, right) => left.timeMs - right.timeMs);
  }

  const stats = summarize(items);
  const outPath = parsed.flags.get("out") ?? join(resolve("downloads"), `${safeFileName(video.title)}.ass`);
  const ass = toAss(items);
  await mkdir(dirname(outPath), { recursive: true });
  await writeFile(outPath, ass, "utf8");

  process.stdout.write(
    `${String(stats.total)} comments  ` +
      `(scroll ${String(stats.scrolling)}, top ${String(stats.top)}, bottom ${String(stats.bottom)}, ` +
      `unsupported ${String(stats.unsupported)})\n`,
  );
  process.stdout.write(
    `  span ${humanDuration(stats.firstMs / 1000)} -> ${humanDuration(stats.lastMs / 1000)}  ` +
      `over a ${humanDuration(video.duration)} video\n`,
  );
  process.stdout.write(`  wrote ${outPath} (${humanBytes(Buffer.byteLength(ass))})\n`);
  return 0;
}

async function commandSubtitle(api: BiliApi, client: HttpClient, parsed: ParsedArgs): Promise<number> {
  if (parsed.target === undefined) throw new Error("subtitle needs a bvid, av number or URL");
  const id = await resolveTarget(client, parsed.target);
  const video = await api.video(id);
  const tracks = await api.subtitles(video.bvid, video.cid);
  if (tracks.length === 0) {
    process.stdout.write("this video has no subtitle tracks (or the account cannot see them)\n");
    return 0;
  }
  const wanted = parsed.flags.get("lang");
  const track = tracks.find((entry) => entry.lan === wanted) ?? tracks[0];
  if (track === undefined) throw new Error("no subtitle track matched");
  const cues = await api.subtitleBody(track.subtitle_url);
  const srt = toSrt(cues);
  const outPath = parsed.flags.get("out") ?? join(resolve("downloads"), `${safeFileName(video.title)}.${track.lan}.srt`);
  await mkdir(dirname(outPath), { recursive: true });
  await writeFile(outPath, srt, "utf8");
  process.stdout.write(`${cues.length} cues from ${track.lan_doc} → ${outPath}\n`);
  return 0;
}

async function commandWbi(api: BiliApi): Promise<number> {
  const result = await api.wbiProbe();
  process.stdout.write(`unsigned: code ${result.unsignedCode}\n`);
  process.stdout.write(`signed:   code ${result.signedCode}\n`);
  if (result.signedCode !== 0) {
    process.stdout.write("the signed call was rejected; the mixin table or the clock is wrong\n");
    return 1;
  }
  process.stdout.write(`signature accepted${result.title === "" ? "" : ` (${result.title})`}\n`);
  if (result.unsignedCode === 0) {
    process.stdout.write(
      "note: the unsigned call was allowed this time, so this run does not prove the\n" +
        "signature was required — Bilibili's risk control is probabilistic.\n",
    );
  }
  return 0;
}

export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
  let parsed: ParsedArgs;
  try {
    parsed = parseArgs(argv);
  } catch (error) {
    process.stderr.write(`${describeError(error)}\n`);
    return 2;
  }

  if (parsed.switches.has("version")) {
    process.stdout.write(`bili-pull ${VERSION}\n`);
    return 0;
  }
  if (parsed.command === "help" || parsed.switches.has("help")) {
    process.stdout.write(`${help()}\n`);
    return 0;
  }

  const client = makeClient(parsed);
  const keys: KeyCache = { keys: undefined, fetchedAt: 0 };
  const api = new BiliApi(client, keys);

  try {
    switch (parsed.command) {
      case "info":
        return await commandInfo(api, client, parsed);
      case "download":
        return await commandDownload(api, client, parsed);
      case "danmaku":
        return await commandDanmaku(api, client, parsed);
      case "subtitle":
        return await commandSubtitle(api, client, parsed);
      case "wbi":
        return await commandWbi(api);
      default:
        process.stderr.write(`unknown command ${parsed.command}\n\n${help()}\n`);
        return 2;
    }
  } catch (error) {
    process.stderr.write(`error: ${describeError(error)}\n`);
    return 1;
  }
}

const invokedDirectly = process.argv[1]?.replace(/\\/g, "/").split("/").pop() === "cli.js";
if (invokedDirectly) {
  main().then((code) => {
    process.exitCode = code;
  });
}

