/**
 * Endpoint wrappers, one method per resource.
 *
 * The class owns three things the raw endpoints do not: URL building, WBI signing
 * where it is needed, and the small amount of normalisation that keeps callers
 * from branching on whether a field arrived as `baseUrl` or `base_url`.
 */

import { BiliError } from "./errors.js";
import type { HttpClient } from "./http.js";
import type { KeyCache, WbiKeys } from "./wbi.js";
import { loadKeys, signQuery } from "./wbi.js";
import type { PageRef, PlayUrl, PlayerData, SubtitleEntry, VideoInfo } from "./types.js";

const API = "https://api.bilibili.com";

/** DASH + HDR + 4K + Dolby audio + Dolby vision + 8K + AV1. */
export const FNVAL_ALL = 16 | 64 | 128 | 256 | 512 | 1024 | 2048;

export interface VideoId {
  readonly kind: "bvid" | "aid";
  readonly value: string;
}

/** Pull a BV id or an av number out of an id, a URL, or a share link body. */
export function parseVideoId(input: string): VideoId | undefined {
  const bv = /(BV[0-9A-Za-z]{10})/.exec(input);
  if (bv?.[1] !== undefined) return { kind: "bvid", value: bv[1] };
  const av = /(?:^|[^0-9A-Za-z])av(\d{1,15})/i.exec(input);
  if (av?.[1] !== undefined) return { kind: "aid", value: av[1] };
  return undefined;
}

export class BiliApi {
  readonly fnval: number;
  /** Base for the `/x/...` endpoints; overridable for a regional proxy. */
  readonly base: string;
  private buvidAttempted = false;

  /** The client is exposed so the server can reuse it for account probes. */
  constructor(
    readonly client: HttpClient,
    private readonly keys: KeyCache,
    fnval: number = FNVAL_ALL,
    apiHost?: string,
  ) {
    this.fnval = fnval;
    this.base = apiHost === undefined || apiHost === "" ? API : `https://${apiHost}`;
  }

  /**
   * Fetch anonymous `buvid3`/`buvid4` fingerprint cookies once into memory so WBI
   * endpoints (`wbi/playurl`, `wbi/v2`) avoid unnecessary `-352` risk control.
   */
  async ensureBuvid(): Promise<void> {
    if (this.buvidAttempted || this.client.hasCookie("buvid3")) {
      this.buvidAttempted = true;
      return;
    }
    this.buvidAttempted = true;
    try {
      const data = await this.client.getJson<{ b_3?: string; b_4?: string }>(
        `${this.base}/x/frontend/finger/spi`,
      );
      if (typeof data?.b_3 === "string" && data.b_3 !== "") {
        this.client.setExtraCookie("buvid3", data.b_3);
      }
      if (typeof data?.b_4 === "string" && data.b_4 !== "") {
        this.client.setExtraCookie("buvid4", data.b_4);
      }
    } catch {
      // Non-fatal: continue gracefully if the fingerprint endpoint is unavailable.
    }
  }

  /**
   * GET an API path and return `data` — or another top-level key, because the
   * pgc endpoints put their payload under `result` rather than `data`.
   */
  async raw<T>(path: string, key = "data"): Promise<T> {
    return this.absolute<T>(`${this.base}${path}`, key);
  }

  /** Same as `raw`, for absolute URLs on another host (live, for example). */
  async absolute<T>(url: string, key = "data"): Promise<T> {
    const envelope = await this.client.getEnvelope<Record<string, unknown>>(url);
    if (envelope.code !== 0) throw new BiliError(envelope.code, envelope.message, url);
    const value = envelope.raw[key];
    if (value === undefined) throw new Error(`response from ${url} has no "${key}"`);
    return value as T;
  }

  private async signedUrl(path: string, params: Readonly<Record<string, string | number>>): Promise<string> {
    const keys: WbiKeys = await loadKeys(this.client, this.keys, undefined, this.base);
    const query = signQuery(params, keys, Math.floor(Date.now() / 1000));
    return `${this.base}${path}?${query}`;
  }

  /** Metadata for one video, including its page list when the upload has several. */
  async video(id: VideoId): Promise<VideoInfo> {
    const query = id.kind === "bvid" ? `bvid=${id.value}` : `aid=${id.value}`;
    const data = await this.client.getJson<VideoInfo>(`${this.base}/x/web-interface/view?${query}`);
    if (data === undefined) throw new Error("view returned no data");
    return data;
  }

  /** Pages of a multi-part upload; falls back to a single synthetic page. */
  pages(video: VideoInfo): PageRef[] {
    if (Array.isArray(video.pages) && video.pages.length > 0) return video.pages;
    return [{ cid: video.cid, page: 1, part: video.title, duration: video.duration }];
  }

  async playurl(bvid: string, cid: number, quality = 127): Promise<PlayUrl> {
    await this.ensureBuvid();
    const params: Record<string, string | number> = {
      bvid,
      cid,
      qn: quality,
      fnval: this.fnval,
      fnver: 0,
      fourk: 1,
      platform: "pc",
    };

    let url: string;
    try {
      url = await this.signedUrl("/x/player/wbi/playurl", params);
    } catch {
      const query = new URLSearchParams(
        Object.entries(params).map(([k, v]): [string, string] => [k, String(v)]),
      ).toString();
      url = `${this.base}/x/player/playurl?${query}`;
    }

    const data = await this.client.getJson<PlayUrl>(url);
    if (data === undefined) throw new Error("playurl returned no data");
    return data;
  }

  /** Raw danmaku payload; it is deflate-compressed XML, not JSON, and capped. */
  async danmaku(cid: number): Promise<Uint8Array> {
    return this.client.getBytes(`${this.base}/x/v1/dm/list.so?oid=${cid}`);
  }

  /** One six-minute protobuf segment of the full archive. */
  async danmakuSegment(cid: number, aid: number, index: number): Promise<Uint8Array> {
    return this.client.getBytes(
      `${this.base}/x/v2/dm/web/seg.so?type=1&oid=${cid}&pid=${aid}&segment_index=${index}`,
    );
  }

  /** Subtitle tracks, signed because the v2 player endpoint requires WBI. */
  async subtitles(bvid: string, cid: number): Promise<SubtitleEntry[]> {
    await this.ensureBuvid();
    const url = await this.signedUrl("/x/player/wbi/v2", { bvid, cid });
    const data = await this.client.getJson<PlayerData>(url);
    return data?.subtitle?.list ?? [];
  }

  /** One subtitle track, decoded into timed lines. */
  async subtitleBody(url: string): Promise<Array<{ from: number; to: number; content: string }>> {
    const absolute = url.startsWith("//") ? `https:${url}` : url;
    const data = await this.client.getJson<{ body?: Array<{ from: number; to: number; content: string }> }>(
      absolute,
    );
    return data?.body ?? [];
  }

  /**
   * Ask a WBI-only endpoint twice, unsigned and signed. Used by `bili-pull wbi`
   * so the signing code has an observable pass/fail instead of a claim.
   */
  async wbiProbe(): Promise<{ unsignedCode: number; signedCode: number; title: string }> {
    const path = "/x/web-interface/wbi/view/detail";
    const params = { bvid: "BV1GJ411x7h7" };
    const unsigned = await this.client
      .getJson<unknown>(`${this.base}${path}?bvid=BV1GJ411x7h7`)
      .then(() => 0)
      .catch((error: unknown) => codeOf(error));
    const signedUrl = await this.signedUrl(path, params);
    const signed = await this.client
      .getJson<{ View?: { title?: string } }>(signedUrl)
      .then((data) => ({ code: 0, title: data?.View?.title ?? "" }))
      .catch((error: unknown) => ({ code: codeOf(error), title: "" }));
    return { unsignedCode: unsigned, signedCode: signed.code, title: signed.title };
  }
}

function codeOf(error: unknown): number {
  const candidate = error as { code?: unknown };
  return typeof candidate.code === "number" ? candidate.code : -1;
}
