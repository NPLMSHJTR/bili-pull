/**
 * CDN host substitution.
 *
 * Bilibili hands back stream URLs on whichever upos node it likes, and some of
 * those nodes are slow from a given network. The host map below lets a user pin a
 * different mirror while keeping everything else about the URL identical.
 *
 * The list is the same set of upos aliases the reference client uses; it is data,
 * not logic, and it changes over time — an unknown key is rejected rather than
 * silently ignored, so a typo does not look like a slow download.
 */

import type { DashStream } from "./types.js";

export const UPOS_HOSTS: Readonly<Record<string, string>> = {
  ks3: "upos-sz-mirrorks3.bilivideo.com",
  ks3b: "upos-sz-mirrorks3b.bilivideo.com",
  ks3c: "upos-sz-mirrorks3c.bilivideo.com",
  ks32: "upos-sz-mirrorks32.bilivideo.com",
  kodo: "upos-sz-mirrorkodo.bilivideo.com",
  kodob: "upos-sz-mirrorkodob.bilivideo.com",
  cos: "upos-sz-mirrorcos.bilivideo.com",
  cosb: "upos-sz-mirrorcosb.bilivideo.com",
  bos: "upos-sz-mirrorbos.bilivideo.com",
  wcs: "upos-sz-mirrorwcs.bilivideo.com",
  wcsb: "upos-sz-mirrorwcsb.bilivideo.com",
  hw: "upos-sz-mirrorhw.bilivideo.com",
  hwb: "upos-sz-mirrorhwb.bilivideo.com",
  upbda2: "upos-sz-upcdnbda2.bilivideo.com",
  upws: "upos-sz-upcdnws.bilivideo.com",
  uptx: "upos-sz-upcdntx.bilivideo.com",
  uphw: "upos-sz-upcdnhw.bilivideo.com",
  js: "upos-tf-all-js.bilivideo.com",
  hk: "cn-hk-eq-bcache-01.bilivideo.com",
  akamai: "upos-hz-mirrorakam.akamaized.net",
};

export function resolveCdn(name: string): string | undefined {
  return UPOS_HOSTS[name.toLowerCase()];
}

/** Replace only the host, leaving path and query (and therefore the signature) intact. */
export function replaceHost(url: string, host: string): string {
  try {
    const parsed = new URL(url);
    parsed.hostname = host;
    return parsed.toString();
  } catch {
    return url;
  }
}

export interface CdnPlan {
  readonly main: string;
  readonly backups: readonly string[];
}

/** Rewrite one stream's primary and backup URLs onto the requested mirrors. */
export function applyCdn(stream: DashStream, plan: CdnPlan): DashStream {
  const primary = stream.baseUrl ?? stream.base_url;
  const backups = stream.backupUrl ?? stream.backup_url ?? [];
  const rewrittenPrimary = primary === undefined ? undefined : replaceHost(primary, plan.main);
  const rewrittenBackups =
    backups.length > 0
      ? backups.flatMap((url) => plan.backups.map((host) => replaceHost(url, host)))
      : primary === undefined
        ? []
        : plan.backups.filter((host) => host !== plan.main).map((host) => replaceHost(primary, host));

  return {
    ...stream,
    ...(rewrittenPrimary === undefined ? {} : { baseUrl: rewrittenPrimary, base_url: rewrittenPrimary }),
    backupUrl: rewrittenBackups,
    backup_url: rewrittenBackups,
  };
}

/** Parse `--cdn hw` or `--cdn hw,kodo,cos` into a plan, rejecting unknown keys. */
export function parseCdnPlan(spec: string): CdnPlan {
  const names = spec
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part !== "");
  if (names.length === 0) throw new Error("--cdn needs at least one host key");
  const [first, ...rest] = names;
  const main = first === undefined ? undefined : resolveCdn(first);
  if (main === undefined) throw new Error(`unknown CDN key "${String(first)}"; known: ${Object.keys(UPOS_HOSTS).join(", ")}`);
  const backups = rest.map((name) => {
    const host = resolveCdn(name);
    if (host === undefined) throw new Error(`unknown CDN key "${name}"`);
    return host;
  });
  return { main, backups: backups.length > 0 ? backups : [main] };
}
