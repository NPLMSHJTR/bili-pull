/**
 * What the user pasted, turned into something the API can act on.
 *
 * One parser for four id shapes — video, bangumi episode, bangumi season, live
 * room — instead of four ad-hoc regexes at each call site. Short links (`b23.tv`)
 * are *not* handled here because resolving them needs a request; `cli` does that
 * once and feeds the final URL back in.
 */

export type Target =
  | { readonly kind: "video"; readonly bvid?: string; readonly aid?: string }
  | { readonly kind: "bangumi"; readonly epId?: number; readonly seasonId?: number }
  | { readonly kind: "live"; readonly roomId: number };

const BV = /(BV[0-9A-Za-z]{10})/;
const AV = /(?:^|[^0-9A-Za-z])av(\d{1,15})/i;
const EP = /bangumi\/play\/ep(\d+)/i;
const SS = /bangumi\/play\/ss(\d+)/i;
const LIVE = /live\.bilibili\.com\/(?:h5\/)?(\d+)/i;

export function parseTarget(input: string): Target | undefined {
  const trimmed = input.trim();
  if (trimmed === "") return undefined;

  const ep = EP.exec(trimmed);
  if (ep?.[1] !== undefined) return { kind: "bangumi", epId: Number.parseInt(ep[1], 10) };
  const ss = SS.exec(trimmed);
  if (ss?.[1] !== undefined) return { kind: "bangumi", seasonId: Number.parseInt(ss[1], 10) };
  const live = LIVE.exec(trimmed);
  if (live?.[1] !== undefined) return { kind: "live", roomId: Number.parseInt(live[1], 10) };

  const bv = BV.exec(trimmed);
  if (bv?.[1] !== undefined) return { kind: "video", bvid: bv[1] };
  const av = AV.exec(trimmed);
  if (av?.[1] !== undefined) return { kind: "video", aid: av[1] };

  // A bare number is ambiguous (room? aid?), so it is only accepted with a prefix.
  const prefixed = /^(?:live|room):(\d+)$/i.exec(trimmed);
  if (prefixed?.[1] !== undefined) return { kind: "live", roomId: Number.parseInt(prefixed[1], 10) };
  return undefined;
}

export function describeTarget(target: Target): string {
  switch (target.kind) {
    case "video":
      return target.bvid !== undefined ? `video ${target.bvid}` : `video av${String(target.aid)}`;
    case "bangumi":
      return target.epId !== undefined
        ? `bangumi ep${String(target.epId)}`
        : `bangumi ss${String(target.seasonId)}`;
    case "live":
      return `live room ${String(target.roomId)}`;
  }
}
