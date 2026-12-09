import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { Server } from "node:http";
import { join } from "node:path";
import test from "node:test";

import { download, planRanges } from "../src/download.js";
import { HttpClient } from "../src/http.js";

interface Harness {
  readonly url: string;
  readonly rangeRequests: number;
  readonly close: () => Promise<void>;
}

/** Serve `payload` from localhost, honouring Range only when asked to. */
async function serve(payload: Buffer, ranged: boolean): Promise<Harness> {
  let rangeRequests = 0;
  const server: Server = createServer((request, response) => {
    const header = request.headers.range;
    if (ranged && typeof header === "string") {
      const match = /bytes=(\d+)-(\d+)/.exec(header);
      if (match?.[1] !== undefined && match[2] !== undefined) {
        rangeRequests += 1;
        const start = Number.parseInt(match[1], 10);
        const end = Math.min(Number.parseInt(match[2], 10), payload.length - 1);
        const body = payload.subarray(start, end + 1);
        response.writeHead(206, {
          "Content-Range": `bytes ${String(start)}-${String(end)}/${String(payload.length)}`,
          "Content-Length": String(body.length),
          "Accept-Ranges": "bytes",
        });
        response.end(body);
        return;
      }
    }
    response.writeHead(200, { "Content-Length": String(payload.length) });
    response.end(payload);
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  return {
    url: `http://127.0.0.1:${String(port)}/file.bin`,
    get rangeRequests() {
      return rangeRequests;
    },
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}

function payloadOf(size: number): Buffer {
  const buffer = Buffer.alloc(size);
  for (let index = 0; index < size; index += 1) buffer[index] = (index * 31 + 7) % 251;
  return buffer;
}

async function workspace(): Promise<string> {
  await mkdir("run", { recursive: true });
  return mkdtemp(join("run", "dl-"));
}

function client(): HttpClient {
  return new HttpClient({ minIntervalMs: 0, random: () => 0, attempts: 3 });
}

test("planRanges covers every byte exactly once", () => {
  assert.deepEqual(planRanges(10, 4), [
    { start: 0, end: 3 },
    { start: 4, end: 7 },
    { start: 8, end: 9 },
  ]);
  const total = 1000;
  const bounds = planRanges(total, 256);
  const covered = bounds.reduce((sum, bound) => sum + (bound.end - bound.start + 1), 0);
  assert.equal(covered, total);
  assert.equal(bounds.at(-1)?.end, total - 1);
});

test("downloads a file in ranges and reassembles it byte for byte", async () => {
  const dir = await workspace();
  const payload = payloadOf(1024 * 1024);
  const harness = await serve(payload, true);
  try {
    const dest = join(dir, "out.bin");
    const result = await download({
      client: client(),
      urls: [harness.url],
      dest,
      jobs: 2,
      chunkSize: 256 * 1024,
    });
    assert.equal(result.ranged, true);
    assert.equal(result.chunks, 4);
    assert.equal(result.bytes, payload.length);
    const written = await readFile(dest);
    assert.ok(written.equals(payload), "downloaded bytes differ from the source");
  } finally {
    await harness.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a rerun reuses complete parts instead of refetching them", async () => {
  const dir = await workspace();
  const payload = payloadOf(512 * 1024);
  const chunkSize = 256 * 1024;
  const dest = join(dir, "out.bin");
  const parts = `${dest}.parts`;
  await mkdir(parts, { recursive: true });
  await writeFile(join(parts, "manifest.json"), JSON.stringify({ total: payload.length, chunkSize }));
  await writeFile(join(parts, "0000.bin"), payload.subarray(0, chunkSize));

  const harness = await serve(payload, true);
  try {
    const result = await download({ client: client(), urls: [harness.url], dest, jobs: 1, chunkSize });
    assert.equal(result.resumedBytes, chunkSize);
    assert.equal(result.chunks, 2);
    // The probe plus exactly the one missing range; the kept range is never asked for.
    assert.equal(harness.rangeRequests, 2);
    const written = await readFile(dest);
    assert.ok(written.equals(payload));
  } finally {
    await harness.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("falls back to a single stream when the server ignores Range", async () => {
  const dir = await workspace();
  const payload = payloadOf(300 * 1024);
  const harness = await serve(payload, false);
  try {
    const dest = join(dir, "out.bin");
    const result = await download({ client: client(), urls: [harness.url], dest, jobs: 4, chunkSize: 64 * 1024 });
    assert.equal(result.ranged, false);
    assert.equal(result.chunks, 1);
    const written = await readFile(dest);
    assert.ok(written.equals(payload));
  } finally {
    await harness.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("reports progress up to the advertised size", async () => {
  const dir = await workspace();
  const payload = payloadOf(400 * 1024);
  const harness = await serve(payload, true);
  const seen: number[] = [];
  try {
    await download({
      client: client(),
      urls: [harness.url],
      dest: join(dir, "out.bin"),
      jobs: 2,
      chunkSize: 100 * 1024,
      onProgress: (progress) => seen.push(progress.received),
    });
    assert.ok(seen.length > 0);
    assert.equal(Math.max(...seen), payload.length);
  } finally {
    await harness.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("maxBytes stops at the requested prefix", async () => {
  const dir = await workspace();
  const payload = payloadOf(500 * 1024);
  const harness = await serve(payload, true);
  try {
    const dest = join(dir, "out.bin");
    const result = await download({
      client: client(),
      urls: [harness.url],
      dest,
      jobs: 2,
      chunkSize: 128 * 1024,
      maxBytes: 200 * 1024,
    });
    assert.equal(result.bytes, 200 * 1024);
    const written = await readFile(dest);
    assert.ok(written.equals(payload.subarray(0, 200 * 1024)));
  } finally {
    await harness.close();
    await rm(dir, { recursive: true, force: true });
  }
});
