/**
 * WBI signing.
 *
 * Bilibili's newer endpoints expect two query parameters that cannot be guessed:
 * `wts` (the client clock, in seconds) and `w_rid` (an MD5 over the sorted query
 * plus a per-session "mixin key"). The mixin key is not issued directly; the
 * server publishes two image URLs in `nav`, and the key is a fixed permutation of
 * the concatenated basenames.
 *
 * This module is deliberately pure: `sign` takes the keys as arguments and returns
 * a query string, so the algorithm can be asserted against known vectors without
 * any network. Only `loadKeys` touches the API.
 */

import { createHash } from "node:crypto";
import type { HttpClient } from "./http.js";

/**
 * The permutation Bilibili applies to `imgKey + subKey`, taken from the published
 * client bundle. It maps output position to input index.
 */
export const MIXIN_KEY_TAB: readonly number[] = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49, 33, 9, 42, 19, 29, 28,
  14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21,
  56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52,
];

export interface WbiKeys {
  readonly imgKey: string;
  readonly subKey: string;
}

/** Turn two image URLs into the 32-character mixin key. */
export function mixinKey(imgKey: string, subKey: string): string {
  const raw = imgKey + subKey;
  const permuted = MIXIN_KEY_TAB.map((index) => raw[index] ?? "").join("");
  return permuted.slice(0, 32);
}

function stripForbidden(value: string): string {
  // Bilibili's reference implementation removes these five characters from
  // values before encoding; keeping them changes the digest.
  return value.replace(/[!'()*]/g, "");
}

/**
 * Build a signed query string.
 *
 * `params` are sorted by key, each value is stripped and percent-encoded, `wts` is
 * injected as a normal parameter, and `w_rid` is appended last.
 */
export function signQuery(
  params: Readonly<Record<string, string | number>>,
  keys: WbiKeys,
  timestampSeconds: number,
): string {
  const table = mixinKey(keys.imgKey, keys.subKey);
  const merged: Record<string, string | number> = { ...params, wts: timestampSeconds };
  const query = Object.keys(merged)
    .sort()
    .map((key) => {
      const value = String(merged[key] ?? "");
      return `${encodeURIComponent(key)}=${encodeURIComponent(stripForbidden(value))}`;
    })
    .join("&");
  const digest = createHash("md5").update(query + table).digest("hex");
  return `${query}&w_rid=${digest}`;
}

/** Extract `imgKey`/`subKey` from the two published image URLs. */
export function keysFromNav(imgUrl: string, subUrl: string): WbiKeys {
  const basename = (url: string): string => {
    const file = url.split("/").pop() ?? "";
    return file.split(".")[0] ?? "";
  };
  return { imgKey: basename(imgUrl), subKey: basename(subUrl) };
}

interface NavData {
  wbi_img?: { img_url?: string; sub_url?: string };
}

export interface KeyCache {
  keys: WbiKeys | undefined;
  fetchedAt: number;
}

/**
 * Fetch and cache the WBI keys.
 *
 * `nav` answers `-101` when no cookie is supplied, but still includes `wbi_img`,
 * which is why anonymous signing works at all. Keys rotate at most daily, so an
 * hour of caching is far below the rotation period and saves a request per call.
 */
export async function loadKeys(
  client: HttpClient,
  cache: KeyCache,
  ttlMs = 60 * 60 * 1000,
  apiBase = "https://api.bilibili.com",
): Promise<WbiKeys> {
  if (cache.keys !== undefined && Date.now() - cache.fetchedAt < ttlMs) return cache.keys;
  // Deliberately lenient: `nav` answers -101 without a cookie and still includes
  // the keys, so the envelope code cannot gate this call.
  const envelope = await client.getEnvelope<NavData>(`${apiBase}/x/web-interface/nav`);
  const data = envelope.data;
  const imgUrl = data?.wbi_img?.img_url;
  const subUrl = data?.wbi_img?.sub_url;
  if (imgUrl === undefined || subUrl === undefined) {
    throw new Error("nav response did not include wbi_img keys");
  }
  cache.keys = keysFromNav(imgUrl, subUrl);
  cache.fetchedAt = Date.now();
  return cache.keys;
}
