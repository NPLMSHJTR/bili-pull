/**
 * A resumable, range-parallel downloader that still makes one request per slot.
 *
 * The interesting part is not the parallelism; it is what happens when it stops.
 * A five-hundred-megabyte 8K track interrupted at 80% should not restart from
 * zero, and a chunk served by a flaky edge node should move to the next mirror
 * instead of failing the whole file. So:
 *
 * - the file is split into fixed-size byte ranges, each written to its own part;
 * - a manifest records the layout, so a rerun reuses every complete part;
 * - each range tries every mirror in turn before giving up;
 * - the assembled file is checked against the advertised length, and only then
 *   renamed into place.
 *
 * The server is probed with `Range: bytes=0-0` across mirrors until one succeeds.
 * If it answers `206` with a `Content-Range`, ranges are supported and the file is
 * split; if it answers `200` the whole body comes down in one stream. Guessing
 * would corrupt files silently.
 */

import { createReadStream, createWriteStream, existsSync } from "node:fs";
import { mkdir, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

import type { HttpClient } from "./http.js";

export interface Progress {
  readonly received: number;
  readonly total: number;
  readonly ratio: number;
  readonly chunksDone: number;
  readonly chunksTotal: number;
}

export interface DownloadOptions {
  readonly client: HttpClient;
  readonly urls: readonly string[];
  readonly dest: string;
  readonly jobs?: number;
  readonly chunkSize?: number;
  /** Stop after this many bytes; used for previews and smoke tests. */
  readonly maxBytes?: number;
  readonly signal?: AbortSignal;
  readonly onProgress?: (progress: Progress) => void;
  readonly resume?: boolean;
}

export interface DownloadResult {
  readonly path: string;
  readonly bytes: number;
  readonly chunks: number;
  readonly resumedBytes: number;
  readonly ranged: boolean;
}

interface Probe {
  readonly total: number;
  readonly ranged: boolean;
}

interface Manifest {
  readonly total: number;
  readonly chunkSize: number;
}

const DEFAULT_CHUNK = 4 * 1024 * 1024;

/** Ask once how large the file is and whether byte ranges are honoured. */
export async function probe(client: HttpClient, url: string, signal?: AbortSignal): Promise<Probe> {
  const response = await client.getResponse(url, {
    headers: { Range: "bytes=0-0" },
    ...(signal === undefined ? {} : { signal }),
  });
  if (response.status === 206) {
    const range = response.headers.get("content-range") ?? "";
    const match = /\/(\d+)\s*$/.exec(range);
    await response.body?.cancel().catch(() => undefined);
    if (match?.[1] !== undefined) {
      return { total: Number.parseInt(match[1], 10), ranged: true };
    }
    return { total: 0, ranged: true };
  }
  const length = Number.parseInt(response.headers.get("content-length") ?? "0", 10);
  await response.body?.cancel().catch(() => undefined);
  return { total: Number.isFinite(length) ? length : 0, ranged: false };
}

/** Probe mirrors in order and promote the first healthy mirror to the front. */
async function probeAny(
  client: HttpClient,
  urls: readonly string[],
  signal?: AbortSignal,
): Promise<{ probed: Probe; orderedUrls: readonly string[] }> {
  let lastError: unknown;
  for (let index = 0; index < urls.length; index += 1) {
    const candidate = urls[index];
    if (candidate === undefined) continue;
    try {
      const probed = await probe(client, candidate, signal);
      if (probed.total <= 0) {
        lastError = new Error("server did not report a length; cannot place ranges safely");
        continue;
      }
      const orderedUrls = [candidate, ...urls.slice(0, index), ...urls.slice(index + 1)];
      return { probed, orderedUrls };
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError instanceof Error ? lastError : new Error("all mirrors failed during probe");
}

export async function download(options: DownloadOptions): Promise<DownloadResult> {
  const { client, urls, dest } = options;
  const jobs = Math.max(1, options.jobs ?? 4);
  // 64 KiB floor: small enough to honour a requested chunk size, large enough
  // that a one-gigabyte file stays under sixteen thousand requests.
  const chunkSize = Math.max(64 * 1024, options.chunkSize ?? DEFAULT_CHUNK);
  const resume = options.resume ?? true;

  if (urls.length === 0) throw new Error("no URLs to download");

  const { probed, orderedUrls } = await probeAny(client, urls, options.signal);
  const total = options.maxBytes === undefined ? probed.total : Math.min(probed.total, options.maxBytes);
  if (total <= 0) throw new Error("server did not report a length; cannot place ranges safely");

  await mkdir(dirname(dest), { recursive: true });

  // `jobs === 1` still uses the chunk path: a single worker over many ranges is
  // resumable, whereas one stream of the whole file is not.
  if (!probed.ranged || total <= chunkSize) {
    const written = await streamWhole(client, orderedUrls, dest, total, options);
    return { path: dest, bytes: written, chunks: 1, resumedBytes: 0, ranged: probed.ranged };
  }

  const partsDir = `${dest}.parts`;
  await mkdir(partsDir, { recursive: true });
  const manifestPath = join(partsDir, "manifest.json");
  const layout: Manifest = { total, chunkSize };
  const existing = await readManifest(manifestPath);
  if (!resume || existing === undefined || existing.total !== layout.total || existing.chunkSize !== layout.chunkSize) {
    await rm(partsDir, { recursive: true, force: true });
    await mkdir(partsDir, { recursive: true });
    await writeFile(manifestPath, JSON.stringify(layout), "utf8");
  }

  const bounds = planRanges(total, chunkSize);
  let received = 0;
  let resumedBytes = 0;
  let done = 0;
  const report = (): void => {
    options.onProgress?.({
      received,
      total,
      ratio: total === 0 ? 0 : received / total,
      chunksDone: done,
      chunksTotal: bounds.length,
    });
  };

  // Parts already on disk count as progress before any request is made.
  for (const [index, bound] of bounds.entries()) {
    const path = partPath(partsDir, index);
    const expected = bound.end - bound.start + 1;
    if (existsSync(path) && (await sizeOf(path)) === expected) {
      received += expected;
      resumedBytes += expected;
      done += 1;
    }
  }
  report();

  let cursor = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      const bound = bounds[index];
      if (bound === undefined) return;
      const path = partPath(partsDir, index);
      const expected = bound.end - bound.start + 1;
      if (existsSync(path) && (await sizeOf(path)) === expected) continue;

      // Counted once, on success: a retried range would otherwise be counted
      // twice, once for the bytes that arrived before the failure.
      const bytes = await fetchRange(client, orderedUrls, bound, path, options.signal);
      if (bytes !== expected) {
        throw new Error(`range ${String(index)} produced ${String(bytes)} bytes, expected ${String(expected)}`);
      }
      received += bytes;
      done += 1;
      report();
    }
  };

  await Promise.all(Array.from({ length: Math.min(jobs, bounds.length) }, () => worker()));

  const assembled = join(partsDir, "assembled.tmp");
  await assemble(partsDir, bounds.length, assembled);
  const size = await sizeOf(assembled);
  if (size !== total) {
    throw new Error(`assembled ${size} bytes but the server advertised ${total}`);
  }
  await rm(dest, { force: true });
  await rename(assembled, dest);
  await rm(partsDir, { recursive: true, force: true });

  return { path: dest, bytes: size, chunks: bounds.length, resumedBytes, ranged: true };
}

interface Bound {
  readonly start: number;
  readonly end: number;
}

export function planRanges(total: number, chunkSize: number): Bound[] {
  const bounds: Bound[] = [];
  for (let start = 0; start < total; start += chunkSize) {
    bounds.push({ start, end: Math.min(total, start + chunkSize) - 1 });
  }
  return bounds;
}

function partPath(partsDir: string, index: number): string {
  return join(partsDir, `${String(index).padStart(4, "0")}.bin`);
}

async function sizeOf(path: string): Promise<number> {
  try {
    return (await stat(path)).size;
  } catch {
    return -1;
  }
}

async function readManifest(path: string): Promise<Manifest | undefined> {
  try {
    const text = await readFile(path, "utf8");
    const parsed = JSON.parse(text) as Partial<Manifest>;
    if (typeof parsed.total !== "number" || typeof parsed.chunkSize !== "number") return undefined;
    return { total: parsed.total, chunkSize: parsed.chunkSize };
  } catch {
    return undefined;
  }
}

class ByteCounter extends Transform {
  written = 0;
  private readonly tap: (bytes: number) => void;

  constructor(tap: (bytes: number) => void) {
    super();
    this.tap = tap;
  }

  override _transform(
    chunk: Buffer,
    _encoding: BufferEncoding,
    callback: (error?: Error | null, data?: Buffer) => void,
  ): void {
    this.written += chunk.length;
    this.tap(chunk.length);
    callback(null, chunk);
  }
}

async function fetchRange(
  client: HttpClient,
  urls: readonly string[],
  bound: Bound,
  path: string,
  signal: AbortSignal | undefined,
): Promise<number> {
  let lastError: unknown;
  for (const url of urls) {
    try {
      const response = await client.getResponse(url, {
        headers: { Range: `bytes=${bound.start}-${bound.end}` },
        ...(signal === undefined ? {} : { signal }),
      });
      if (response.status !== 206) {
        // The mirror ignored the range; taking its body would poison the part.
        await response.body?.cancel().catch(() => undefined);
        throw new Error("mirror ignored the Range header");
      }
      const body = response.body;
      if (body === null) throw new Error("empty response body");
      const counter = new ByteCounter(() => undefined);
      await pipeline(
        Readable.fromWeb(body as unknown as NodeReadableStream),
        counter,
        createWriteStream(path),
        signal === undefined ? {} : { signal },
      );
      return counter.written;
    } catch (error) {
      lastError = error;
      await rm(path, { force: true });
    }
  }
  throw lastError instanceof Error ? lastError : new Error("all mirrors failed");
}

async function streamWhole(
  client: HttpClient,
  urls: readonly string[],
  dest: string,
  total: number,
  options: DownloadOptions,
): Promise<number> {
  const staging = `${dest}.tmp`;
  const cap = total;
  let lastError: unknown;

  for (const url of urls) {
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    try {
      const response = await client.getResponse(url, options.signal === undefined ? {} : { signal: options.signal });
      const body = response.body;
      if (body === null) throw new Error("empty response body");

      handle = await open(staging, "w");
      let received = 0;
      for await (const chunk of Readable.fromWeb(body as unknown as NodeReadableStream)) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
        const piece = received + buffer.length > cap ? buffer.subarray(0, cap - received) : buffer;
        await handle.write(piece);
        received += piece.length;
        options.onProgress?.({
          received,
          total: cap,
          ratio: cap === 0 ? 0 : received / cap,
          chunksDone: 1,
          chunksTotal: 1,
        });
        if (received >= cap) {
          await body.cancel().catch(() => undefined);
          break;
        }
      }
      await handle.close();
      handle = undefined;

      if (cap > 0 && received !== cap) {
        throw new Error(`downloaded ${String(received)} bytes but expected ${String(cap)}`);
      }
      await rm(dest, { force: true });
      await rename(staging, dest);
      return received;
    } catch (error) {
      lastError = error;
      if (handle !== undefined) await handle.close().catch(() => undefined);
      await rm(staging, { force: true }).catch(() => undefined);
      if (options.signal?.aborted === true) throw error;
    }
  }

  throw lastError instanceof Error ? lastError : new Error("all mirrors failed");
}

async function assemble(partsDir: string, count: number, dest: string): Promise<void> {
  // Streamed, not buffered: a resume of an 8K track can hold hundreds of parts,
  // and reading them all into memory would defeat the point of chunking.
  const out = createWriteStream(dest);
  for (let index = 0; index < count; index += 1) {
    await pipeline(createReadStream(partPath(partsDir, index)), out, { end: false });
  }
  await new Promise<void>((resolve, reject) => {
    out.end((error?: Error | null) => (error ? reject(error) : resolve()));
  });
}
