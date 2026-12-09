import assert from "node:assert/strict";
import test from "node:test";

import { availability, codecOf, pickAudio, pickVideo, resolveQuality, urlsOf } from "../src/playurl.js";
import type { DashAudio, DashStream, PlayUrl } from "../src/types.js";

function video(id: number, codecid: number, bandwidth: number, height = id): DashStream {
  return {
    id,
    bandwidth,
    codecid,
    height,
    baseUrl: `https://cdn.example/${String(id)}-${String(codecid)}.m4s`,
    backupUrl: [`https://backup.example/${String(id)}-${String(codecid)}.m4s`],
  };
}

function audio(bandwidth: number): DashAudio {
  return { id: 30280, bandwidth, baseUrl: "https://cdn.example/audio.m4s" };
}

const PLAY: PlayUrl = {
  quality: 80,
  timelength: 1000,
  dash: {
    duration: 1000,
    video: [
      video(120, 7, 6000),
      video(80, 7, 3000),
      video(80, 12, 2200),
      video(64, 7, 1500),
      video(32, 7, 800),
    ],
    audio: [audio(132000), audio(192000)],
  },
};

test("resolveQuality accepts aliases and numbers", () => {
  assert.equal(resolveQuality("1080p"), 80);
  assert.equal(resolveQuality("1080P+"), 112);
  assert.equal(resolveQuality("4k"), 120);
  assert.equal(resolveQuality(64), 64);
  assert.equal(resolveQuality(undefined), 80);
  assert.equal(resolveQuality("nonsense"), 80);
});

test("pickVideo treats quality as a ceiling", () => {
  const stream = pickVideo(PLAY, { quality: "1080p" });
  assert.equal(stream.id, 80);
  const lower = pickVideo(PLAY, { quality: "480p" });
  assert.equal(lower.id, 32);
  const tooHigh = pickVideo(PLAY, { quality: "8k" });
  assert.equal(tooHigh.id, 120);
});

test("pickVideo prefers the requested codec but falls back", () => {
  const hevc = pickVideo(PLAY, { quality: "1080p", codec: "hevc" });
  assert.equal(hevc.codecid, 12);
  // No AV1 exists at 1080p, so the highest-bandwidth AVC wins instead of failing.
  const av1 = pickVideo(PLAY, { quality: "1080p", codec: "av1" });
  assert.equal(av1.codecid, 7);
  assert.equal(av1.bandwidth, 3000);
});

test("pickVideo throws when there is no DASH track", () => {
  assert.throws(() => pickVideo({ quality: 80, timelength: 0, durl: [] }), /no DASH video track/);
});

test("availability de-duplicates qualities and lists their codecs", () => {
  const tracks = availability(PLAY);
  assert.deepEqual(
    tracks.map((track) => track.qualityId),
    [120, 80, 64, 32],
  );
  const at1080 = tracks.find((track) => track.qualityId === 80);
  assert.deepEqual(at1080?.codecs, ["avc", "hevc"]);
});

test("pickAudio takes the highest bitrate and honours an explicit preference", () => {
  const best = pickAudio(PLAY);
  assert.equal(best?.bandwidth, 192000);
  const dolbyPlay: PlayUrl = {
    ...PLAY,
    dash: { ...PLAY.dash!, dolby: { audio: [audio(320000)] }, flac: { audio: { ...audio(900000), id: 30250 } } },
  };
  assert.equal(pickAudio(dolbyPlay, "flac")?.bandwidth, 900000);
  assert.equal(pickAudio(dolbyPlay, "dolby")?.bandwidth, 320000);
});

test("urlsOf puts the primary URL first and drops empties", () => {
  const urls = urlsOf({ id: 80, bandwidth: 1, baseUrl: "https://a", backupUrl: ["https://b", ""] });
  assert.deepEqual(urls, ["https://a", "https://b"]);
  const snake = urlsOf({ id: 80, bandwidth: 1, base_url: "https://c", backup_url: ["https://d"] });
  assert.deepEqual(snake, ["https://c", "https://d"]);
});

test("codecOf reads codecid before the codecs string", () => {
  assert.equal(codecOf({ id: 80, bandwidth: 1, codecid: 13 }), "av1");
  assert.equal(codecOf({ id: 80, bandwidth: 1, codecs: "hvc1.1.6" }), "hevc");
  assert.equal(codecOf({ id: 80, bandwidth: 1, codecs: "av01.0.08M" }), "av1");
  assert.equal(codecOf({ id: 80, bandwidth: 1 }), "avc");
});
