import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { Server } from "node:http";
import { join } from "node:path";
import test from "node:test";

import { BiliApi } from "../src/api.js";
import { applyCdn, parseCdnPlan } from "../src/cdn.js";
import { download } from "../src/download.js";
import { HttpClient } from "../src/http.js";
import { pickAudio } from "../src/playurl.js";
import type { DashAudio, DashStream, PlayUrl } from "../src/types.js";

test("getResponse clears header timeout once headers arrive so long streams survive", async () => {
  const server: Server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "video/x-flv" });
    res.write(Buffer.from("FLV-PART-1"));
    setTimeout(() => {
      res.end(Buffer.from("-PART-2"));
    }, 180);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const addr = server.address();
  const port = typeof addr === "object" && addr !== null ? addr.port : 0;

  try {
    // timeoutMs (90ms) is shorter than total stream duration (180ms), so this only
    // succeeds when timeout is cleared upon header receipt.
    const http = new HttpClient({ minIntervalMs: 0, timeoutMs: 90, attempts: 1 });
    const response = await http.getResponse(`http://127.0.0.1:${String(port)}/live.flv`);
    const body = await response.text();
    assert.equal(body, "FLV-PART-1-PART-2");
  } finally {
    await new Promise<void>((done) => server.close(() => done()));
  }
});

test("download fails over from broken primary mirror during probe and streamWhole, cleaning .tmp on failure", async () => {
  await mkdir("run", { recursive: true });
  const dir = await mkdtemp(join("run", "failover-"));
  const payload = Buffer.alloc(128 * 1024, 42);

  const server: Server = createServer((req, res) => {
    if (req.url === "/bad") {
      res.writeHead(503);
      res.end("down");
      return;
    }
    if (req.url === "/truncated") {
      res.writeHead(200, { "Content-Length": String(payload.length) });
      res.end(payload.subarray(0, 1024));
      return;
    }
    res.writeHead(200, { "Content-Length": String(payload.length) });
    res.end(payload);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const addr = server.address();
  const port = typeof addr === "object" && addr !== null ? addr.port : 0;
  const base = `http://127.0.0.1:${String(port)}`;

  try {
    const http = new HttpClient({ minIntervalMs: 0, random: () => 0, attempts: 1 });
    const dest = join(dir, "ok.bin");
    const result = await download({
      client: http,
      urls: [`${base}/bad`, `${base}/good`],
      dest,
      chunkSize: 256 * 1024,
    });
    assert.equal(result.bytes, payload.length);
    assert.ok((await readFile(dest)).equals(payload));

    const brokenDest = join(dir, "broken.bin");
    await assert.rejects(
      download({ client: http, urls: [`${base}/truncated`], dest: brokenDest, chunkSize: 256 * 1024 }),
    );
    assert.equal(existsSync(`${brokenDest}.tmp`), false, ".tmp staging file must be cleaned on failure");
  } finally {
    await new Promise<void>((done) => server.close(() => done()));
    await rm(dir, { recursive: true, force: true });
  }
});

test("BiliApi.playurl uses WBI signing, respects custom apiHost and fnval, and attaches buvid3", async () => {
  const original = globalThis.fetch;
  const seen: Array<{ url: string; cookie: string }> = [];

  globalThis.fetch = (async (input: unknown, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    seen.push({ url, cookie: headers.Cookie ?? "" });
    if (url.includes("/x/frontend/finger/spi")) {
      return new Response(JSON.stringify({ code: 0, data: { b_3: "BUVID3_TEST", b_4: "BUVID4_TEST" } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.includes("/x/web-interface/nav")) {
      return new Response(
        JSON.stringify({
          code: -101,
          data: {
            wbi_img: {
              img_url: "https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png",
              sub_url: "https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png",
            },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response(JSON.stringify({ code: 0, data: { quality: 120, timelength: 1000 } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch;

  try {
    const http = new HttpClient({ minIntervalMs: 0, random: () => 0 });
    const api = new BiliApi(http, { keys: undefined, fetchedAt: 0 }, 16, "proxy.example.test");
    await api.playurl("BV1xx411c7mD", 12345, 120);

    const playCall = seen.find((entry) => entry.url.includes("/x/player/wbi/playurl"));
    assert.ok(playCall !== undefined, "expected WBI-signed /x/player/wbi/playurl request");
    assert.ok(playCall.url.startsWith("https://proxy.example.test/x/player/wbi/playurl?"));
    assert.match(playCall.url, /fnval=16/);
    assert.match(playCall.url, /w_rid=[0-9a-f]{32}/);
    assert.match(playCall.cookie, /buvid3=BUVID3_TEST/);
  } finally {
    globalThis.fetch = original;
  }
});

test("pickAudio auto mode pools all audio groups and picks highest bandwidth", () => {
  const track = (id: number, bandwidth: number): DashAudio => ({
    id,
    bandwidth,
    baseUrl: `https://cdn.example/${String(id)}.m4s`,
  });
  const play: PlayUrl = {
    quality: 80,
    timelength: 1000,
    dash: {
      duration: 1000,
      video: [],
      dolby: { audio: [track(30250, 320000)] },
      flac: { audio: track(30251, 900000) },
      audio: [track(30280, 192000)],
    },
  };
  assert.equal(pickAudio(play, "auto")?.bandwidth, 900000);
});

test("applyCdn fans out backups from baseUrl when Bilibili omits backupUrl", () => {
  const stream: DashStream = {
    id: 80,
    bandwidth: 3000,
    baseUrl: "https://upos-sz-mirrorcos.bilivideo.com/v/abc.m4s?e=1",
    backupUrl: [],
  };
  const rewritten = applyCdn(stream, parseCdnPlan("hw,kodo,cos"));
  assert.equal(new URL(rewritten.baseUrl ?? "").hostname, "upos-sz-mirrorhw.bilivideo.com");
  assert.deepEqual(
    (rewritten.backupUrl ?? []).map((u) => new URL(u).hostname),
    ["upos-sz-mirrorkodo.bilivideo.com", "upos-sz-mirrorcos.bilivideo.com"],
  );
});
