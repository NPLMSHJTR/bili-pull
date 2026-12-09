import assert from "node:assert/strict";
import test from "node:test";

import { assignLanes } from "../src/danmaku-layout.js";
import type { LaneRequest } from "../src/danmaku-layout.js";

const SCREEN = 1280;
const SCROLL_MS = 8000;
const FIXED_MS = 4500;
const GAP = 12;

function options(laneCount: number): {
  screenWidth: number;
  laneCount: number;
  scrollDurationMs: number;
  fixedDurationMs: number;
  gap: number;
} {
  return { screenWidth: SCREEN, laneCount, scrollDurationMs: SCROLL_MS, fixedDurationMs: FIXED_MS, gap: GAP };
}

function request(index: number, timeMs: number, width: number, kind: LaneRequest["kind"] = "scroll"): LaneRequest {
  return { index, timeMs, width, kind };
}

test("two comments at the same instant take different lanes", () => {
  const results = assignLanes([request(0, 0, 200), request(1, 0, 200)], options(4));
  assert.deepEqual(
    results.map((result) => result.lane),
    [0, 1],
  );
});

test("a comment is dropped when every lane is busy", () => {
  const requests = Array.from({ length: 5 }, (_, index) => request(index, 0, 200));
  const results = assignLanes(requests, options(3));
  assert.deepEqual(
    results.map((result) => result.lane),
    [0, 1, 2, -1, -1],
  );
});

test("a narrow follower reuses the lane; a much wider one is refused", () => {
  // Same width, three seconds later: both travel at the same speed, so the gap never
  // closes and the lane is safe to reuse.
  const same = assignLanes([request(0, 0, 40), request(1, 3000, 40)], options(1));
  assert.deepEqual(same.map((result) => result.lane), [0, 0]);

  // A wide follower is faster than the narrow leader and would catch it before the
  // leader exits, so it must take another lane (here: be dropped).
  const wide = assignLanes([request(0, 0, 40), request(1, 1000, 800)], options(1));
  assert.deepEqual(wide.map((result) => result.lane), [0, -1]);
});

test("a much later comment fits in the same lane", () => {
  const results = assignLanes([request(0, 0, 40), request(1, 7000, 40)], options(1));
  assert.deepEqual(
    results.map((result) => result.lane),
    [0, 0],
  );
});

test("pinned comments stack and then release their row", () => {
  const results = assignLanes(
    [
      request(0, 0, 100, "top"),
      request(1, 10, 100, "top"),
      request(2, 20, 100, "top"),
      request(3, FIXED_MS + 30, 100, "top"),
    ],
    options(2),
  );
  assert.deepEqual(
    results.map((result) => result.lane),
    [0, 1, -1, 0],
  );
});

test("top and bottom comments do not compete for the same rows", () => {
  const results = assignLanes([request(0, 0, 100, "top"), request(1, 0, 100, "bottom")], options(1));
  assert.deepEqual(
    results.map((result) => result.lane),
    [0, 0],
  );
});

test("scrolling speed grows with text width so every comment crosses in the same time", () => {
  const results = assignLanes([request(0, 0, 100), request(1, 0, 400)], options(2));
  const narrow = results[0];
  const wide = results[1];
  assert.ok(narrow && wide);
  assert.equal(Math.round(narrow.speed), Math.round((SCREEN + 100) / (SCROLL_MS / 1000)));
  assert.equal(Math.round(wide.speed), Math.round((SCREEN + 400) / (SCROLL_MS / 1000)));
  assert.ok(wide.speed > narrow.speed);
});

/**
 * The real check: no two comments in one lane ever overlap on screen.
 *
 * The rule in `assignLanes` is conservative but approximate, so this samples the
 * trajectories at 60 fps and compares every pair that shares a lane. If the algebra
 * is wrong for some width and timing combination, this fails.
 */
test("simulated playback shows no overlap within a lane", () => {
  const laneCount = 8;
  let seed = 20261209;
  const random = (): number => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };

  const requests: LaneRequest[] = [];
  let time = 0;
  for (let index = 0; index < 400; index += 1) {
    time += Math.round(random() * 220);
    const width = 40 + Math.round(random() * 320);
    const roll = random();
    const kind: LaneRequest["kind"] = roll < 0.08 ? "top" : roll < 0.16 ? "bottom" : "scroll";
    requests.push(request(index, time, width, kind));
  }

  const results = assignLanes(requests, options(laneCount));
  const assigned = results.filter((result) => result.lane >= 0);
  assert.ok(assigned.length > 0);

  const byLane = new Map<number, Array<{ start: number; width: number; speed: number; duration: number; kind: string }>>();
  for (const result of assigned) {
    const source = requests[result.index];
    if (source === undefined) continue;
    const list = byLane.get(result.lane) ?? [];
    list.push({
      start: result.startMs,
      width: source.width,
      speed: result.speed,
      duration: result.durationMs,
      kind: source.kind,
    });
    byLane.set(result.lane, list);
  }

  const headAt = (item: { start: number; speed: number }, atMs: number): number =>
    SCREEN - (item.speed * (atMs - item.start)) / 1000;

  let violations = 0;
  for (const [, lane] of byLane) {
    // Two scrolling comments in one row must never touch.
    for (let atMs = 0; atMs <= time + SCROLL_MS; atMs += 16) {
      const scrolling = lane
        .filter((item) => item.kind === "scroll")
        .filter((item) => atMs >= item.start && atMs <= item.start + item.duration)
        .map((item) => ({ head: headAt(item, atMs), tail: headAt(item, atMs) + item.width }))
        .filter((item) => item.head < SCREEN && item.tail > 0)
        .sort((left, right) => left.head - right.head);

      for (let index = 0; index + 1 < scrolling.length; index += 1) {
        const left = scrolling[index];
        const right = scrolling[index + 1];
        if (left === undefined || right === undefined) continue;
        if (left.tail > right.head + 0.5) violations += 1;
      }
    }

    // A pinned comment and any scrolling comment in the same row must not coexist:
    // the pinned one sits mid-screen and the scrolling one would pass through it.
    for (const pinned of lane) {
      if (pinned.kind === "scroll") continue;
      for (const moving of lane) {
        if (moving.kind !== "scroll") continue;
        const overlapStart = Math.max(pinned.start, moving.start);
        const overlapEnd = Math.min(pinned.start + pinned.duration, moving.start + moving.duration);
        if (overlapEnd > overlapStart) violations += 1;
      }
    }
  }

  assert.equal(violations, 0, `found ${String(violations)} overlapping frame(s) in the same lane`);
});
