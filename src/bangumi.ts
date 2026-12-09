/**
 * Bangumi (番剧/影视) resolution.
 *
 * A season is addressed two ways — by episode (`ep_id`) or by season (`season_id`)
 * — and both return the same episode list. Playback then moves to a different
 * endpoint (`/pgc/player/web/playurl`) keyed by `ep_id` rather than `bvid`, which is
 * why this cannot simply reuse the video path.
 */

import type { BiliApi } from "./api.js";
import type { PageRef, PlayUrl } from "./types.js";

export interface Episode {
  readonly epId: number;
  readonly bvid: string;
  readonly cid: number;
  readonly title: string;
  readonly longTitle: string;
  readonly index: number;
}

export interface Season {
  readonly seasonId: number;
  readonly title: string;
  readonly episodes: readonly Episode[];
}

interface SeasonResponse {
  season_id?: number;
  season_title?: string;
  title?: string;
  episodes?: Array<{
    id?: number;
    ep_id?: number;
    bvid?: string;
    cid?: number;
    title?: string;
    long_title?: string;
  }>;
}

export async function fetchSeason(
  api: BiliApi,
  query: { epId?: number; seasonId?: number },
): Promise<Season> {
  const params = new URLSearchParams();
  if (query.epId !== undefined) params.set("ep_id", String(query.epId));
  if (query.seasonId !== undefined) params.set("season_id", String(query.seasonId));
  // The pgc family nests its payload under `result`, not `data`.
  const data = await api.raw<SeasonResponse>(`/pgc/view/web/season?${params.toString()}`, "result");

  const episodes = (data.episodes ?? []).map((item, index) => ({
    epId: item.ep_id ?? item.id ?? 0,
    bvid: item.bvid ?? "",
    cid: item.cid ?? 0,
    title: item.title ?? "",
    longTitle: item.long_title ?? item.title ?? "",
    index: index + 1,
  }));
  if (episodes.length === 0) throw new Error("this season has no playable episodes");

  return {
    seasonId: data.season_id ?? query.seasonId ?? 0,
    title: data.season_title ?? data.title ?? `season ${String(query.seasonId ?? 0)}`,
    episodes,
  };
}

/** Bangumi playback, keyed by `ep_id`; the envelope nests the payload under `result`. */
export async function fetchBangumiPlayUrl(
  api: BiliApi,
  epId: number,
  cid: number,
  quality: number,
): Promise<PlayUrl> {
  const query = new URLSearchParams({
    ep_id: String(epId),
    cid: String(cid),
    qn: String(quality),
    fnval: String(api.fnval),
    fourk: "1",
  });
  return api.raw<PlayUrl>(`/pgc/player/web/playurl?${query.toString()}`, "result");
}

/** A bangumi episode is described like a page so the download path stays shared. */
export function asPage(episode: Episode): PageRef {
  return {
    cid: episode.cid,
    page: episode.index,
    part: episode.longTitle === "" ? episode.title : episode.longTitle,
    duration: 0,
  };
}
