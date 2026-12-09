/**
 * QR login, cookie persistence, and the account probe.
 *
 * Bilibili's web login is a QR handshake: ask for a key, show the URL as a QR code
 * to the phone app, then poll until the phone confirms. The confirmation arrives as
 * `Set-Cookie` headers on the poll response, which is the only reason the poll has
 * to use the raw response rather than `getJson`.
 *
 * The cookie file is written with mode 0600 and deliberately kept in the working
 * directory (`.cookie.json`, git-ignored) rather than the home directory, so a
 * checkout stays self-contained and leaves no trace elsewhere.
 */

import { existsSync } from "node:fs";
import { chmod, readFile, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

import type { HttpClient } from "./http.js";

const GENERATE = "https://passport.bilibili.com/x/passport-login/web/qrcode/generate";
const POLL = "https://passport.bilibili.com/x/passport-login/web/qrcode/poll";
const NAV = "https://api.bilibili.com/x/web-interface/nav";

/** Poll status codes returned in `data.code`. */
const NOT_SCANNED = 86101;
const SCANNED = 86090;
const EXPIRED = 86038;

export type LoginPhase = "waiting" | "scanned" | "confirmed" | "expired";

export interface Challenge {
  readonly url: string;
  readonly key: string;
}

export interface PollResult {
  readonly phase: LoginPhase;
  readonly message: string;
  readonly cookies?: Record<string, string>;
}

export interface Account {
  readonly isLogin: boolean;
  readonly uname: string;
  readonly level: number;
  readonly coins: number;
}

export function cookieFile(): string {
  return resolve(process.env["BILI_COOKIE_FILE"] ?? ".cookie.json");
}

export async function createChallenge(client: HttpClient): Promise<Challenge> {
  const data = await client.getJson<{ url?: string; qrcode_key?: string }>(GENERATE);
  if (data?.url === undefined || data.qrcode_key === undefined) {
    throw new Error("login endpoint did not return a QR URL");
  }
  return { url: data.url, key: data.qrcode_key };
}

export async function pollOnce(client: HttpClient, key: string): Promise<PollResult> {
  const response = await client.getResponse(`${POLL}?qrcode_key=${encodeURIComponent(key)}`);
  const cookies = collectCookies(response.headers);
  const payload = (await response.json()) as {
    code?: number;
    message?: string;
    data?: { code?: number; message?: string };
  };
  const inner = payload.data?.code ?? payload.code ?? -1;
  const message = payload.data?.message ?? payload.message ?? "";

  if (inner === 0) {
    return Object.keys(cookies).length > 0
      ? { phase: "confirmed", message, cookies }
      : { phase: "confirmed", message: "confirmed without cookies", cookies: {} };
  }
  if (inner === SCANNED) return { phase: "scanned", message };
  if (inner === NOT_SCANNED) return { phase: "waiting", message };
  if (inner === EXPIRED) return { phase: "expired", message };
  return { phase: "waiting", message: message === "" ? `unexpected code ${String(inner)}` : message };
}

export interface WaitOptions {
  readonly intervalMs?: number;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly onTick?: (phase: LoginPhase, elapsedMs: number) => void;
}

/** Poll until the phone confirms, the QR expires, or the caller gives up. */
export async function waitForLogin(
  client: HttpClient,
  key: string,
  options: WaitOptions = {},
): Promise<Record<string, string>> {
  const interval = options.intervalMs ?? 1500;
  const timeout = options.timeoutMs ?? 180_000;
  const started = Date.now();

  for (;;) {
    const result = await pollOnce(client, key);
    options.onTick?.(result.phase, Date.now() - started);
    if (result.phase === "confirmed") return result.cookies ?? {};
    if (result.phase === "expired") throw new Error("the QR code expired; run login again");
    if (Date.now() - started > timeout) throw new Error("login timed out");
    if (options.signal?.aborted === true) throw new Error("login cancelled");
    await new Promise((done) => setTimeout(done, interval));
  }
}

export async function saveCookies(cookies: Record<string, string>): Promise<string> {
  const path = cookieFile();
  const payload = JSON.stringify(cookies, null, 2);
  await writeFile(path, `${payload}\n`, { encoding: "utf8", mode: 0o600 });
  // `mode` is ignored on Windows, but chmod keeps POSIX checkouts honest.
  await chmod(path, 0o600).catch(() => undefined);
  return path;
}

export async function loadCookies(): Promise<string | undefined> {
  const path = cookieFile();
  if (!existsSync(path)) return undefined;
  try {
    const parsed = JSON.parse(await readFile(path, "utf8")) as unknown;
    if (parsed === null || typeof parsed !== "object") return undefined;
    const entries = Object.entries(parsed as Record<string, unknown>).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    );
    if (entries.length === 0) return undefined;
    return entries.map(([name, value]) => `${name}=${value}`).join("; ");
  } catch {
    return undefined;
  }
}

export async function clearCookies(): Promise<boolean> {
  const path = cookieFile();
  if (!existsSync(path)) return false;
  await rm(path, { force: true });
  return true;
}

export async function account(client: HttpClient): Promise<Account> {
  const data = await client.getJson<{
    isLogin?: boolean;
    uname?: string;
    money?: number;
    level_info?: { current_level?: number };
  }>(NAV);
  return {
    isLogin: data?.isLogin === true,
    uname: data?.uname ?? "",
    level: data?.level_info?.current_level ?? 0,
    coins: data?.money ?? 0,
  };
}

function collectCookies(headers: Headers): Record<string, string> {
  const jar: Record<string, string> = {};
  // Node 20+ exposes every Set-Cookie; `get("set-cookie")` would join them wrongly.
  const values = typeof headers.getSetCookie === "function" ? headers.getSetCookie() : [];
  for (const raw of values) {
    const pair = raw.split(";")[0] ?? "";
    const index = pair.indexOf("=");
    if (index <= 0) continue;
    const name = pair.slice(0, index).trim();
    const value = pair.slice(index + 1).trim();
    if (name !== "") jar[name] = value;
  }
  return jar;
}

export function cookieProbe(account: Account): string {
  if (!account.isLogin) return "not logged in";
  return `${account.uname} (level ${String(account.level)}, ${String(account.coins)} coins)`;
}
