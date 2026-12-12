/**
 * Choosing one video track and one audio track out of a DASH manifest.
 *
 * `playurl` returns every representation the account is entitled to, and the
 * caller usually wants "1080p, AVC if you have it". Two rules make that
 * predictable:
 *
 * 1. Quality is a ceiling, not an equality. Asking for 1080p on a 720p upload
 *    yields 720p rather than an error, because the useful answer is "the best you
 *    can actually get".
 * 2. Codec is a preference, never a filter. If the preferred codec is missing at
 *    the chosen quality, the highest-bandwidth variant of that quality wins.
 */

import type { DashAudio, DashStream, PlayUrl } from "./types.js";

export type Codec = "avc" | "hevc" | "av1";

const QUALITY_LABELS: Readonly<Record<number, string>> = {
  127: "8K",
  126: "Dolby",
  125: "HDR",
  120: "4K",
  116: "1080P60",
  112: "1080P+",
  80: "1080P",
  74: "720P60",
  64: "720P",
  32: "480P",
  16: "360P",
  6: "240P",
};

const QUALITY_ALIASES: Readonly<Record<string, number>> = {
  "8k": 127,
  "4k": 120,
  "1080p60": 116,
  "1080p+": 112,
  "1080p": 80,
  "720p60": 74,
  "720p": 64,
  "480p": 32,
  "360p": 16,
  "240p": 6,
};


/** Map "1080p" or "80" to a numeric quality id. Unknown input falls back to 1080p. */
export function resolveQuality(input: string | number | undefined): number {
  if (input === undefined) return 80;
  if (typeof input === "number") return input;
  const alias = QUALITY_ALIASES[input.toLowerCase()];
  if (alias !== undefined) return alias;
  const numeric = Number.parseInt(input, 10);
  return Number.isFinite(numeric) ? numeric : 80;
}

export function resolveCodec(input: string | undefined): Codec {
  const value = (input ?? "avc").toLowerCase();
  if (value === "hevc" || value === "h265") return "hevc";
  if (value === "av1") return "av1";
  return "avc";
}

export function labelFor(qualityId: number): string {
  return QUALITY_LABELS[qualityId] ?? `q${qualityId}`;
}

export function codecOf(stream: DashStream): Codec {
  const id = stream.codecid;
  if (id === 13) return "av1";
  if (id === 12) return "hevc";
  if (id === 7) return "avc";
  const codecs = (stream.codecs ?? "").toLowerCase();
  if (codecs.startsWith("av01")) return "av1";
  if (codecs.startsWith("hev") || codecs.startsWith("hvc")) return "hevc";
  return "avc";
}

export function urlsOf(stream: DashStream): string[] {
  const primary = stream.baseUrl ?? stream.base_url ?? "";
  const backups = stream.backupUrl ?? stream.backup_url ?? [];
  return [primary, ...backups].filter((url) => url !== "");
}

export interface Availability {
  readonly qualityId: number;
  readonly label: string;
  readonly codecs: readonly Codec[];
  readonly heights: readonly number[];
}

/** A stable, de-duplicated list of what is on offer, best first. */
export function availability(play: PlayUrl): Availability[] {
  const video = play.dash?.video ?? [];
  const byQuality = new Map<number, { codecs: Set<Codec>; heights: Set<number> }>();
  for (const stream of video) {
    const entry = byQuality.get(stream.id) ?? { codecs: new Set<Codec>(), heights: new Set<number>() };
    entry.codecs.add(codecOf(stream));
    if (typeof stream.height === "number" && stream.height > 0) entry.heights.add(stream.height);
    byQuality.set(stream.id, entry);
  }
  return [...byQuality.entries()]
    .sort((a, b) => b[0] - a[0])
    .map(([qualityId, entry]) => ({
      qualityId,
      label: labelFor(qualityId),
      codecs: [...entry.codecs].sort(),
      heights: [...entry.heights].sort((a, b) => b - a),
    }));
}

export interface PickOptions {
  readonly quality?: string | number | undefined;
  readonly codec?: string | undefined;
}

/** The best available track at or below the requested quality. */
export function pickVideo(play: PlayUrl, options: PickOptions = {}): DashStream {
  const video = play.dash?.video ?? [];
  if (video.length === 0) {
    throw new Error("this video has no DASH video track; try a different fnval or quality");
  }
  const wanted = resolveQuality(options.quality);
  const codec = resolveCodec(options.codec);
  const ids = [...new Set(video.map((stream) => stream.id))].sort((a, b) => b - a);
  const chosenId = ids.includes(wanted) ? wanted : (ids.find((id) => id <= wanted) ?? ids[ids.length - 1] ?? wanted);
  const sameQuality = video.filter((stream) => stream.id === chosenId);
  const sameCodec = sameQuality.filter((stream) => codecOf(stream) === codec);
  const pool = sameCodec.length > 0 ? sameCodec : sameQuality;
  return pool.reduce((best, current) => (current.bandwidth > best.bandwidth ? current : best));
}

/** Highest-bandwidth audio, with an optional first-choice group for Dolby or FLAC. */
export function pickAudio(play: PlayUrl, prefer: "auto" | "dolby" | "flac" = "auto"): DashAudio | undefined {
  const dolby = play.dash?.dolby?.audio ?? [];
  const flacTrack = play.dash?.flac?.audio;
  const flac = flacTrack === undefined || flacTrack === null ? [] : [flacTrack];
  const normal = play.dash?.audio ?? [];

  // A preference is a group ordering, so a preferred track wins even when a
  // higher-bandwidth track exists. "auto" pools everything and takes the max.
  const groups: DashAudio[][] =
    prefer === "flac"
      ? [flac, dolby, normal]
      : prefer === "dolby"
        ? [dolby, flac, normal]
        : [[...flac, ...dolby, ...normal]];

  for (const group of groups) {
    if (group.length > 0) {
      return group.reduce((best, current) => (current.bandwidth > best.bandwidth ? current : best));
    }
  }
  return undefined;
}
