import assert from "node:assert/strict";
import { mkdir, readFile, rm, mkdtemp } from "node:fs/promises";
import { createServer } from "node:http";
import type { Server } from "node:http";
import { join } from "node:path";
import test from "node:test";

import { HttpClient } from "../src/http.js";
import { parsePlaylist, record } from "../src/live.js";

const SEG_A = Buffer.alloc(2048, 0x47);
const SEG_B = Buffer.alloc(1024, 0x47);

async function workspace(): Promise<string> {
  await mkdir("run", { recursive: true });
  return mkdtemp(join("run", "live-"));
}

function client(): HttpClient {
  return new HttpClient({ minIntervalMs: 0, random: () => 0, attempts: 3, timeoutMs: 8000 });
}

test("parsePlaylist reads sequence numbers and resolves relative URIs", () => {
  const text = [
    "#EXTM3U",
    "#EXT-X-VERSION:3",
    "#EXT-X-TARGETDURATION:4",
    "#EXT-X-MEDIA-SEQUENCE:120",
    "#EXTINF:4.000,",
    "seg120.ts",
    "#EXTINF:4.000,",
    "/abs/seg121.ts",
  ].join("\n");
  const playlist = parsePlaylist(text, "https://cdn.example/live/index.m3u8");
  assert.equal(playlist.master, false);
  assert.equal(playlist.targetDuration, 4);
  assert.deepEqual(
    playlist.segments.map((segment) => segment.sequence),
    [120, 121],
  );
  assert.equal(playlist.segments[0]?.uri, "https://cdn.example/live/seg120.ts");
  assert.equal(playlist.segments[1]?.uri, "https://cdn.example/abs/seg121.ts");
});

test("parsePlaylist recognises a master playlist", () => {
  const text = [
    "#EXTM3U",
    "#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1280x720",
    "720p.m3u8",
  ].join("\n");
  const playlist = parsePlaylist(text, "https://cdn.example/master.m3u8");
  assert.equal(playlist.master, true);
  assert.deepEqual(playlist.variants, ["https://cdn.example/720p.m3u8"]);
});

test("parsePlaylist rejects something that is not a playlist", () => {
  assert.throws(() => parsePlaylist("<html></html>", "https://x"), /not an HLS playlist/);
});

test("record appends an FLV byte stream until the byte limit", async () => {
  const dir = await workspace();
  const server: Server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "video/x-flv" });
    const chunk = Buffer.alloc(4096, 0x01);
    let sent = 0;
    const timer = setInterval(() => {
      if (sent >= 64 * 1024) {
        clearInterval(timer);
        response.end();
        return;
      }
      response.write(chunk);
      sent += chunk.length;
    }, 5);
    response.on("close", () => clearInterval(timer));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  try {
    const result = await record(client(), `http://127.0.0.1:${String(port)}/live.flv`, join(dir, "clip"), {
      maxBytes: 16 * 1024,
    });
    assert.equal(result.container, "flv");
    assert.equal(result.stoppedBy, "limit");
    assert.ok(result.bytes >= 16 * 1024);
    const written = await readFile(result.path);
    assert.equal(written.subarray(0, 4).toString("hex"), "01010101");
  } finally {
    await new Promise<void>((done) => server.close(() => done()));
    await rm(dir, { recursive: true, force: true });
  }
});

test("record follows an HLS playlist and concatenates the segments", async () => {
  const dir = await workspace();
  const playlistText = [
    "#EXTM3U",
    "#EXT-X-VERSION:3",
    "#EXT-X-TARGETDURATION:1",
    "#EXT-X-MEDIA-SEQUENCE:0",
    "#EXTINF:1.0,",
    "seg0.ts",
    "#EXTINF:1.0,",
    "seg1.ts",
    "#EXT-X-ENDLIST",
  ].join("\n");

  const server: Server = createServer((request, response) => {
    const path = request.url ?? "/";
    if (path.startsWith("/live.m3u8")) {
      response.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" });
      response.end(playlistText);
      return;
    }
    if (path.startsWith("/seg0.ts")) {
      response.writeHead(200, { "content-type": "video/mp2t" });
      response.end(SEG_A);
      return;
    }
    if (path.startsWith("/seg1.ts")) {
      response.writeHead(200, { "content-type": "video/mp2t" });
      response.end(SEG_B);
      return;
    }
    response.writeHead(404);
    response.end();
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  try {
    const result = await record(client(), `http://127.0.0.1:${String(port)}/live.m3u8`, join(dir, "clip"), {
      maxSeconds: 0.2,
    });
    assert.equal(result.container, "ts");
    assert.equal(result.segments, 2);
    assert.equal(result.bytes, SEG_A.length + SEG_B.length);
    const written = await readFile(result.path);
    // Concatenation must preserve order: every byte here is the 0x47 TS sync byte.
    assert.ok(written.equals(Buffer.concat([SEG_A, SEG_B])));
  } finally {
    await new Promise<void>((done) => server.close(() => done()));
    await rm(dir, { recursive: true, force: true });
  }
});
