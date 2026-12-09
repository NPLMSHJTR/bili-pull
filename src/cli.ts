#!/usr/bin/env node
/**
 * Command line surface.
 *
 * Nine verbs sharing one client: `info`, `download`, `danmaku`, `subtitle`, `live`,
 * `login`, `logout`, `whoami`, `serve`. Running with no verb drops into an
 * interactive prompt — the mode the reference client offers exclusively; here it is
 * a convenience on top of a scriptable CLI rather than the only way in.
 */

import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { dirname, join, resolve } from "node:path";

import { BiliApi } from "./api.js";
import { account, clearCookies, cookieProbe, createChallenge, loadCookies, saveCookies, waitForLogin } from "./auth.js";
import { fetchBangumiPlayUrl, fetchSeason } from "./bangumi.js";
import { applyCdn, parseCdnPlan } from "./cdn.js";
import type { CdnPlan } from "./cdn.js";
import { inflatePayload, parseDanmaku, parseDanmakuSegment, summarize, toAss } from "./danmaku.js";
import type { DanmakuItem } from "./danmaku.js";
import { download } from "./download.js";
import type { Progress } from "./download.js";
import { describeError } from "./errors.js";
import { bar, humanBytes, humanDuration, safeFileName, table } from "./format.js";
import { HttpClient } from "./http.js";
import { liveStream, record, roomInfo } from "./live.js";
import { ffmpegVersion, manualCommand, mux } from "./mux.js";
import { availability, labelFor, pickAudio, pickVideo, urlsOf } from "./playurl.js";
import { startServer } from "./server.js";
import { cuesToAss, toSrt } from "./subtitle.js";
import { parseTarget } from "./targets.js";
import type { Target } from "./targets.js";
import type { PlayUrl } from "./types.js";
import type { KeyCache } from "./wbi.js";

const VERSION = "0.2.0";

interface ParsedArgs {
  readonly command: string;
  readonly target: string | undefined;
  readonly flags: Map<string, string>;
  readonly switches: Set<string>;
}

const FLAGS = new Set([
  "cookie",
  "cookie-file",
  "interval",
  "out",
  "quality",
  "codec",
  "page",
  "jobs",
  "chunk",
  "max-bytes",
  "lang",
  "cdn",
  "port",
  "host",
  "timeout",
  "api-host",
  "format",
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

/** One downloadable unit: a video page or a bangumi episode. */
interface JobPage {
  readonly bvid: string;
  readonly aid: number;
  readonly cid: number;
  readonly page: number;
  readonly part: string;
  readonly duration: number;
  readonly epId?: number;
}

interface Job {
  readonly title: string;
  readonly kind: "video" | "bangumi";
  readonly pages: readonly JobPage[];
}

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

  return { command: positional[0] ?? "interactive", target: positional[1], flags, switches };
}

function help(): string {
  return [
    `bili-pull ${VERSION}`,
    "",
    "Usage: bili-pull <command> [target] [options]",
    "       bili-pull                        (interactive prompt)",
    "",
    "Commands",
    "  info       metadata, pages and available tracks",
    "  download   video, bangumi episode or live room (auto-detected)",
    "  danmaku    full danmaku archive to .ass",
    "  subtitle   subtitle tracks to .srt",
    "  live       record a live room to .flv until Ctrl+C",
    "  login      QR login, saves .cookie.json",
    "  logout     delete the saved cookie",
    "  whoami     show the current account",
    "  serve      web player + JSON API (default http://127.0.0.1:8080/)",
    "  wbi        verify WBI signing against a signed-only endpoint",
    "",
    "Options",
    "  --quality <8k|4k|1080p|720p|qn>   quality ceiling (default 1080p)",
    "  --codec <avc|hevc|av1>            codec preference (default avc)",
    "  --page <n> | --all-pages          page inside a multi-part upload",
    "  --out <dir>                       output directory (default ./downloads)",
    "  --jobs <n> --chunk <mib>          range concurrency and size",
    "  --max-bytes <n>                   stop after n bytes (preview)",
    "  --cdn <main[,backup...]>          rewrite stream hosts, e.g. hw,kodo,cos",
    "  --audio-only --no-mux             skip video / skip ffmpeg merge",
    "  --cookie <cookie>                 account cookie (or BILI_COOKIE)",
    "  --cookie-file <path>              cookie store (default ./.cookie.json)",
    "  --interval <ms>                   request spacing (default 400)",
    "  --api-host <host>                 regional API proxy for /x and /pgc (or BILI_API_PROXY)",
    "  --format <srt|ass>                subtitle format (default srt)",
    "  --port <n> --host <addr>          server bind (default 8080, 127.0.0.1)",
    "  --json --verbose --xml            machine output / retry logs / capped XML danmaku",
  ].join("\n");
}

function makeClient(parsed: ParsedArgs, cookieOverride?: string): HttpClient {
  const cookie = cookieOverride ?? parsed.flags.get("cookie") ?? process.env["BILI_COOKIE"];
  const interval = Number.parseInt(parsed.flags.get("interval") ?? "400", 10);
  const verbose = parsed.switches.has("verbose");
  return new HttpClient({
    ...(cookie === undefined || cookie === "" ? {} : { cookie }),
    minIntervalMs: Number.isFinite(interval) && interval >= 0 ? interval : 400,
    ...(verbose
      ? {
          onRetry: (info) => {
            process.stderr.write(`retry ${String(info.attempt)} in ${String(info.delayMs)}ms: ${info.reason}\n`);
          },
        }
      : {}),
  });
}

async function resolveInput(client: HttpClient, input: string): Promise<Target> {
  const direct = parseTarget(input);
  if (direct !== undefined) return direct;
  if (!/^https?:\/\//i.test(input)) throw new Error(`not a BV id, av number, bangumi or live URL: ${input}`);
  const response = await client.getResponse(input);
  await response.body?.cancel().catch(() => undefined);
  const resolved = parseTarget(response.url);
  if (resolved === undefined) throw new Error(`redirect did not contain a known id: ${response.url}`);
  return resolved;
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
      `(${String(progress.chunksDone)}/${String(progress.chunksTotal)} ranges)`;
    width = Math.max(width, line.length);
    process.stderr.write(`\r${line.padEnd(width)}`);
    if (progress.ratio >= 1) process.stderr.write("\n");
  };
}

async function buildJob(api: BiliApi, target: Target): Promise<Job> {
  if (target.kind === "live") throw new Error("live rooms are recorded, not listed");
  if (target.kind === "bangumi") {
    const season = await fetchSeason(api, {
      ...(target.epId === undefined ? {} : { epId: target.epId }),
      ...(target.seasonId === undefined ? {} : { seasonId: target.seasonId }),
    });
    return {
      title: season.title,
      kind: "bangumi",
      pages: season.episodes.map((episode) => ({
        bvid: episode.bvid,
        aid: 0,
        cid: episode.cid,
        page: episode.index,
        part: episode.longTitle,
        duration: 0,
        epId: episode.epId,
      })),
    };
  }
  const id =
    target.bvid !== undefined
      ? { kind: "bvid" as const, value: target.bvid }
      : { kind: "aid" as const, value: String(target.aid) };
  const video = await api.video(id);
  return {
    title: video.title,
    kind: "video",
    pages: api.pages(video).map((page) => ({
      bvid: video.bvid,
      aid: video.aid,
      cid: page.cid,
      page: page.page,
      part: page.part,
      duration: page.duration,
    })),
  };
}

async function playFor(api: BiliApi, page: JobPage, qn: number): Promise<PlayUrl> {
  if (page.epId !== undefined) return fetchBangumiPlayUrl(api, page.epId, page.cid, qn);
  return api.playurl(page.bvid, page.cid, qn);
}

const QUALITY_MAX = 127;

async function commandInfo(api: BiliApi, client: HttpClient, parsed: ParsedArgs): Promise<number> {
  if (parsed.target === undefined) throw new Error("info needs a target");
  const target = await resolveInput(client, parsed.target);
  if (target.kind === "live") {
    const room = await roomInfo(api, target.roomId);
    process.stdout.write(`room ${String(room.roomId)} · ${room.liveStatus === 1 ? "live" : "offline"}\n`);
    if (room.liveStatus === 1) {
      const stream = await liveStream(api, room.roomId);
      process.stdout.write(`  current qn ${String(stream.currentQn)}\n`);
      for (const quality of stream.qualities) {
        process.stdout.write(`    ${String(quality.qn).padStart(6)}  ${quality.desc}\n`);
      }
    }
    return 0;
  }

  const job = await buildJob(api, target);
  const first = job.pages[0];
  if (first === undefined) throw new Error("nothing to show");

  if (parsed.switches.has("json")) {
    process.stdout.write(
      `${JSON.stringify(
        {
          kind: job.kind,
          title: job.title,
          pages: job.pages.map((page) => ({ page: page.page, cid: page.cid, part: page.part })),
        },
        null,
        2,
      )}\n`,
    );
    return 0;
  }

  process.stdout.write(`${job.title}\n  ${job.kind} · ${String(job.pages.length)} page(s)\n`);
  if (job.pages.length > 1) {
    for (const page of job.pages.slice(0, 12)) {
      process.stdout.write(`    P${String(page.page)}  ${humanDuration(page.duration)}  ${page.part}\n`);
    }
    if (job.pages.length > 12) process.stdout.write(`    ... and ${String(job.pages.length - 12)} more\n`);
  }

  const play = await playFor(api, first, QUALITY_MAX).catch((error: unknown) => {
    process.stdout.write(`\n  tracks unavailable: ${describeError(error)}\n`);
    return undefined;
  });
  if (play === undefined) return 0;
  const tracks = availability(play);
  if (tracks.length > 0) {
    process.stdout.write("\n  video tracks\n");
    const rows = [["quality", "id", "codecs", "height"]];
    for (const track of tracks) {
      rows.push([track.label, String(track.qualityId), track.codecs.join("+"), track.heights.join("/")]);
    }
    process.stdout.write(
      `${table(rows, ["l", "r", "l", "r"])
        .split("\n")
        .map((line) => `    ${line}`)
        .join("\n")}\n`,
    );
  }
  const audio = play.dash?.audio ?? [];
  if (audio.length > 0) {
    const best = audio.reduce((left, right) => (right.bandwidth > left.bandwidth ? right : left));
    process.stdout.write(`\n  audio: ${String(audio.length)} tracks, best ${(best.bandwidth / 1000).toFixed(0)} kbps\n`);
  }
  if (play.durl !== undefined && play.durl.length > 0 && play.dash === undefined) {
    process.stdout.write(`\n  progressive (durl) only · ${String(play.durl.length)} segment(s)\n`);
  }
  return 0;
}

async function downloadOne(
  client: HttpClient,
  play: PlayUrl,
  page: JobPage,
  base: string,
  outDir: string,
  parsed: ParsedArgs,
  plan: CdnPlan | undefined,
): Promise<number> {
  const jobs = Number.parseInt(parsed.flags.get("jobs") ?? "4", 10);
  const chunkMiB = Number.parseFloat(parsed.flags.get("chunk") ?? "4");
  const chunkSize = Math.round((Number.isFinite(chunkMiB) ? chunkMiB : 4) * 1024 * 1024);
  const maxRaw = parsed.flags.get("max-bytes");
  const maxBytes = maxRaw === undefined ? undefined : Number.parseInt(maxRaw, 10);
  const audioOnly = parsed.switches.has("audio-only");
  let written = 0;

  if (!audioOnly && play.dash !== undefined) {
    const picked = pickVideo(play, {
      quality: parsed.flags.get("quality"),
      codec: parsed.flags.get("codec"),
    });
    const stream = plan === undefined ? picked : applyCdn(picked, plan);
    const dest = join(outDir, `${base}.m4s`);
    const result = await download({
      client,
      urls: urlsOf(stream),
      dest,
      jobs: Number.isFinite(jobs) ? jobs : 4,
      chunkSize,
      ...(maxBytes === undefined ? {} : { maxBytes }),
      onProgress: progressPrinter(`${labelFor(stream.id)} video`),
    });
    written += result.bytes;
    process.stdout.write(
      `  ${dest}  ${humanBytes(result.bytes)}  ${String(result.chunks)} range(s)` +
        `${result.resumedBytes > 0 ? `, ${humanBytes(result.resumedBytes)} resumed` : ""}\n`,
    );
  }

  if (play.dash === undefined && play.durl !== undefined && play.durl.length > 0) {
    for (const part of play.durl) {
      const dest = join(outDir, `${base}_${String(part.order)}.flv`);
      const result = await download({
        client,
        urls: [part.url, ...(part.backup_url ?? [])],
        dest,
        jobs: 1,
        chunkSize,
        ...(maxBytes === undefined ? {} : { maxBytes }),
        onProgress: progressPrinter(`segment ${String(part.order)}`),
      });
      written += result.bytes;
      process.stdout.write(`  ${dest}  ${humanBytes(result.bytes)}\n`);
    }
    return written;
  }

  const audioStream = pickAudio(play);
  if (audioStream !== undefined) {
    const stream = plan === undefined ? audioStream : applyCdn(audioStream, plan);
    const dest = join(outDir, `${base}.m4a`);
    const result = await download({
      client,
      urls: urlsOf(stream),
      dest,
      jobs: Number.isFinite(jobs) ? jobs : 4,
      chunkSize,
      ...(maxBytes === undefined ? {} : { maxBytes }),
      onProgress: progressPrinter("audio"),
    });
    written += result.bytes;
    process.stdout.write(`  ${dest}  ${humanBytes(result.bytes)}\n`);
  }

  if (!audioOnly && !parsed.switches.has("no-mux")) {
    const videoPath = join(outDir, `${base}.m4s`);
    const audioPath = join(outDir, `${base}.m4a`);
    if (existsSync(videoPath) && existsSync(audioPath)) {
      if (ffmpegVersion() !== undefined) {
        const output = join(outDir, `${base}.mp4`);
        const result = mux(videoPath, audioPath, output);
        process.stdout.write(result.ok ? `  muxed ${output}\n` : `  mux failed: ${result.message}\n`);
      } else {
        process.stdout.write(
          `  no ffmpeg found; merge later with:\n    ${manualCommand(videoPath, audioPath, join(outDir, `${base}.mp4`))}\n`,
        );
      }
    }
  }

  void page;
  return written;
}

async function commandDownload(api: BiliApi, client: HttpClient, parsed: ParsedArgs): Promise<number> {
  if (parsed.target === undefined) throw new Error("download needs a target");
  const target = await resolveInput(client, parsed.target);
  if (target.kind === "live") return commandLive(api, client, parsed, target.roomId);

  const job = await buildJob(api, target);
  const outDir = resolve(parsed.flags.get("out") ?? "downloads");
  await mkdir(outDir, { recursive: true });

  const wanted = parsed.flags.get("page");
  const selected = parsed.switches.has("all-pages")
    ? job.pages
    : job.pages.filter((page) => page.page === (wanted === undefined ? 1 : Number.parseInt(wanted, 10)));
  if (selected.length === 0) throw new Error(`no page ${String(wanted)} in this ${job.kind}`);

  const cdnSpec = parsed.flags.get("cdn");
  const plan = cdnSpec === undefined ? undefined : parseCdnPlan(cdnSpec);

  let total = 0;
  for (const page of selected) {
    const play = await playFor(api, page, QUALITY_MAX);
    const base = safeFileName(job.title) + (job.pages.length > 1 ? `_P${String(page.page)}` : "");
    total += await downloadOne(client, play, page, base, outDir, parsed, plan);
  }
  process.stdout.write(`done, ${humanBytes(total)} written\n`);
  return 0;
}

async function commandLive(
  api: BiliApi,
  client: HttpClient,
  parsed: ParsedArgs,
  roomId?: number,
): Promise<number> {
  const raw = roomId ?? parsed.target;
  if (raw === undefined) throw new Error("live needs a room id or URL");
  const target = typeof raw === "number" ? { kind: "live" as const, roomId: raw } : parseTarget(raw);
  if (target === undefined || target.kind !== "live") throw new Error("not a live room");

  const room = await roomInfo(api, target.roomId);
  if (room.liveStatus !== 1) {
    process.stdout.write(`room ${String(room.roomId)} is offline\n`);
    return 1;
  }
  const wantedQn = parsed.flags.get("quality");
  const stream = await liveStream(api, room.roomId, wantedQn === undefined ? 10_000 : Number.parseInt(wantedQn, 10));

  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const outDir = resolve(parsed.flags.get("out") ?? "downloads");
  await mkdir(outDir, { recursive: true });
  const destBase = join(outDir, `live_${String(room.roomId)}_${stamp}`);
  process.stdout.write(`room ${String(room.roomId)} · qn ${String(stream.currentQn)}\n`);

  const controller = new AbortController();
  const stop = (): void => controller.abort();
  process.once("SIGINT", stop);

  let lastReport = 0;
  const started = Date.now();
  const result = await record(client, stream.url, destBase, {
    signal: controller.signal,
    onBytes: (bytes) => {
      const now = Date.now();
      if (now - lastReport < 1000) return;
      lastReport = now;
      const rate = bytes / Math.max(1, (now - started) / 1000);
      process.stderr.write(`\rrecording ${humanBytes(bytes)}  ${(rate / 1024 / 1024).toFixed(2)} MB/s  Ctrl+C to stop`);
    },
  }).catch((error: unknown) => {
    process.stderr.write(`\nrecording failed: ${describeError(error)}\n`);
    return undefined;
  });

  process.removeListener("SIGINT", stop);
  process.stderr.write("\n");
  if (result === undefined) return 1;
  const why =
    result.stoppedBy === "signal" ? "stopped by user" : result.stoppedBy === "limit" ? "limit reached" : "stream ended";
  process.stdout.write(
    `  ${result.path}  ${humanBytes(result.bytes)}  ${result.container}, ` +
      `${String(result.segments)} unit(s), ${why}\n`,
  );
  if (ffmpegVersion() !== undefined) {
    process.stdout.write(
      `  remux: ffmpeg -y -i "${result.path}" -c copy "${result.path.replace(/\.(ts|flv)$/, ".mp4")}"\n`,
    );
  }
  return 0;
}

async function commandDanmaku(api: BiliApi, client: HttpClient, parsed: ParsedArgs): Promise<number> {
  if (parsed.target === undefined) throw new Error("danmaku needs a target");
  const target = await resolveInput(client, parsed.target);
  if (target.kind === "live") throw new Error("live rooms have no danmaku archive endpoint");
  const job = await buildJob(api, target);
  const pageNumber = Number.parseInt(parsed.flags.get("page") ?? "1", 10);
  const page = job.pages.find((candidate) => candidate.page === pageNumber) ?? job.pages[0];
  if (page === undefined) throw new Error("no page to read");

  let items: DanmakuItem[];
  if (parsed.switches.has("xml")) {
    items = parseDanmaku(inflatePayload(await api.danmaku(page.cid)));
  } else {
    // Six-minute segments. When the page duration is unknown (bangumi), probe until
    // a segment comes back empty instead of guessing a count.
    const expected = page.duration > 0 ? Math.ceil(page.duration / 360) : 1;
    const limit = page.duration > 0 ? Math.min(50, Math.max(1, expected)) : 30;
    items = [];
    for (let index = 1; index <= limit; index += 1) {
      const part = parseDanmakuSegment(await api.danmakuSegment(page.cid, page.aid, index));
      if (part.length === 0 && page.duration === 0) break;
      items.push(...part);
    }
    items.sort((left, right) => left.timeMs - right.timeMs);
  }

  const stats = summarize(items);
  const outPath = parsed.flags.get("out") ?? join(resolve("downloads"), `${safeFileName(job.title)}.ass`);
  await mkdir(dirname(outPath), { recursive: true });
  const ass = toAss(items);
  await writeFile(outPath, ass, "utf8");
  process.stdout.write(
    `${String(stats.total)} comments (scroll ${String(stats.scrolling)}, top ${String(stats.top)}, ` +
      `bottom ${String(stats.bottom)}, unsupported ${String(stats.unsupported)})\n`,
  );
  process.stdout.write(`  wrote ${outPath} (${humanBytes(Buffer.byteLength(ass))})\n`);
  return 0;
}

async function commandSubtitle(api: BiliApi, client: HttpClient, parsed: ParsedArgs): Promise<number> {
  if (parsed.target === undefined) throw new Error("subtitle needs a target");
  const target = await resolveInput(client, parsed.target);
  if (target.kind === "live") throw new Error("live rooms have no subtitle tracks");
  const job = await buildJob(api, target);
  const page = job.pages[0];
  if (page === undefined) throw new Error("no page to read");
  const tracks = await api.subtitles(page.bvid, page.cid);
  if (tracks.length === 0) {
    process.stdout.write("no subtitle tracks (or the account cannot see them)\n");
    return 0;
  }
  const wanted = parsed.flags.get("lang");
  const track = tracks.find((entry) => entry.lan === wanted) ?? tracks[0];
  if (track === undefined) throw new Error("no subtitle track matched");
  const cues = await api.subtitleBody(track.subtitle_url);
  const outPath =
    parsed.flags.get("out") ?? join(resolve("downloads"), `${safeFileName(job.title)}.${track.lan}.srt`);
  await mkdir(dirname(outPath), { recursive: true });
  const format = (parsed.flags.get("format") ?? "srt").toLowerCase();
  if (format !== "srt" && format !== "ass") throw new Error(`--format must be srt or ass, not ${format}`);
  if (format === "ass") {
    const target = outPath.replace(/\.srt$/i, ".ass");
    await writeFile(target, cuesToAss(cues), "utf8");
    process.stdout.write(`${String(cues.length)} cues from ${track.lan_doc} -> ${target}\n`);
    return 0;
  }
  await writeFile(outPath, toSrt(cues), "utf8");
  process.stdout.write(`${String(cues.length)} cues from ${track.lan_doc} -> ${outPath}\n`);
  return 0;
}

async function commandLogin(parsed: ParsedArgs): Promise<number> {
  const client = makeClient(parsed, "");
  const challenge = await createChallenge(client);
  process.stdout.write("Open this URL on a phone with the Bilibili app and confirm:\n");
  process.stdout.write(`  ${challenge.url}\n\n`);
  process.stdout.write("(The terminal does not draw the QR image; the URL above is what it would encode.)\n\n");

  const cookies = await waitForLogin(client, challenge.key, {
    timeoutMs: Number.parseInt(parsed.flags.get("timeout") ?? "180000", 10),
    onTick: (phase, elapsed) => {
      const seconds = Math.round(elapsed / 1000);
      if (phase === "scanned") process.stderr.write(`\rscanned, waiting for confirmation (${String(seconds)}s)`);
      else if (phase === "waiting") process.stderr.write(`\rwaiting for scan (${String(seconds)}s)`);
    },
  });
  const path = await saveCookies(cookies);
  process.stderr.write("\n");
  process.stdout.write(`saved ${String(Object.keys(cookies).length)} cookies to ${path}\n`);
  const header = Object.entries(cookies)
    .map(([name, value]) => `${name}=${value}`)
    .join("; ");
  const who = await account(makeClient(parsed, header));
  process.stdout.write(`${cookieProbe(who)}\n`);
  return 0;
}

async function commandWhoami(parsed: ParsedArgs): Promise<number> {
  const saved = parsed.flags.get("cookie") ?? (await loadCookies());
  if (saved === undefined) {
    process.stdout.write("not logged in (run `bili-pull login`)\n");
    return 1;
  }
  const who = await account(makeClient(parsed, saved));
  process.stdout.write(`${cookieProbe(who)}\n`);
  return who.isLogin ? 0 : 1;
}

async function commandServe(parsed: ParsedArgs): Promise<number> {
  const saved = parsed.flags.get("cookie") ?? (await loadCookies());
  const port = Number.parseInt(parsed.flags.get("port") ?? "8080", 10);
  const server = await startServer({
    port: Number.isFinite(port) ? port : 8080,
    host: parsed.flags.get("host") ?? "127.0.0.1",
    downloadDir: resolve(parsed.flags.get("out") ?? "downloads"),
    ...(saved === undefined ? {} : { cookie: saved }),
    intervalMs: Number.parseInt(parsed.flags.get("interval") ?? "300", 10),
  });
  process.stdout.write(`player: ${server.url}\n`);
  process.stdout.write("press Ctrl+C to stop\n");
  await new Promise<void>((done) => {
    process.once("SIGINT", () => done());
  });
  await server.close();
  return 0;
}

async function commandWbi(api: BiliApi): Promise<number> {
  const result = await api.wbiProbe();
  process.stdout.write(`unsigned: code ${String(result.unsignedCode)}\n`);
  process.stdout.write(`signed:   code ${String(result.signedCode)}\n`);
  if (result.signedCode !== 0) {
    process.stdout.write("the signed call was rejected; the mixin table or the clock is wrong\n");
    return 1;
  }
  process.stdout.write(`signature accepted${result.title === "" ? "" : ` (${result.title})`}\n`);
  if (result.unsignedCode === 0) {
    process.stdout.write(
      "note: the unsigned call was allowed this time, so this run does not prove the\n" +
        "signature was required; Bilibili's risk control is probabilistic.\n",
    );
  }
  return 0;
}

async function interactive(api: BiliApi, client: HttpClient, parsed: ParsedArgs): Promise<number> {
  const who = await account(client).catch(() => undefined);
  process.stdout.write(
    who === undefined || !who.isLogin
      ? "bili-pull interactive (anonymous; `login` raises the available qualities)\n"
      : `bili-pull interactive as ${who.uname}\n`,
  );
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const ask = (prompt: string): Promise<string> =>
    new Promise((done) => {
      rl.question(prompt, (answer) => done(answer.trim()));
    });

  for (;;) {
    const input = await ask("bili-pull> ");
    if (input === "" || input === "q" || input === "quit" || input === "exit") break;
    const [verb, ...rest] = input.split(/\s+/);
    const isVerb = verb === "download" || verb === "info" || verb === "danmaku";
    const target = isVerb ? rest[0] : input;
    const command = isVerb ? verb : "download";
    if (target === undefined || target === "") continue;

    if (command === "download") await commandDownload(api, client, { ...parsed, target }).catch(report);
    else if (command === "info") await commandInfo(api, client, { ...parsed, target }).catch(report);
    else await commandDanmaku(api, client, { ...parsed, target }).catch(report);
  }
  rl.close();
  return 0;
}

function report(error: unknown): void {
  process.stderr.write(`error: ${describeError(error)}\n`);
}

export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
  let parsed: ParsedArgs;
  try {
    parsed = parseArgs(argv);
  } catch (error) {
    process.stderr.write(`${describeError(error)}\n`);
    return 2;
  }

  const cookieFile = parsed.flags.get("cookie-file");
  if (cookieFile !== undefined) process.env["BILI_COOKIE_FILE"] = cookieFile;
  if (parsed.switches.has("version")) {
    process.stdout.write(`bili-pull ${VERSION}\n`);
    return 0;
  }
  if (parsed.command === "help" || parsed.switches.has("help")) {
    process.stdout.write(`${help()}\n`);
    return 0;
  }

  const saved = parsed.flags.get("cookie") ?? (await loadCookies());
  const client = makeClient(parsed, saved ?? "");
  const keys: KeyCache = { keys: undefined, fetchedAt: 0 };
  const api = new BiliApi(client, keys, undefined, parsed.flags.get("api-host") ?? process.env["BILI_API_PROXY"]);

  try {
    switch (parsed.command) {
      case "interactive":
        return await interactive(api, client, parsed);
      case "info":
        return await commandInfo(api, client, parsed);
      case "download":
        return await commandDownload(api, client, parsed);
      case "danmaku":
        return await commandDanmaku(api, client, parsed);
      case "subtitle":
        return await commandSubtitle(api, client, parsed);
      case "live":
        return await commandLive(api, client, parsed);
      case "login":
        return await commandLogin(parsed);
      case "logout":
        process.stdout.write((await clearCookies()) ? "cookie removed\n" : "no cookie file\n");
        return 0;
      case "whoami":
        return await commandWhoami(parsed);
      case "serve":
        return await commandServe(parsed);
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
