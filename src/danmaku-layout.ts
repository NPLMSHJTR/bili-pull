/**
 * Danmaku lane allocation.
 *
 * The reference client gets this from the `danmaku` npm package. Reimplementing it
 * rather than depending on it means the rule has to be stated and tested, so here it
 * is.
 *
 * A scrolling comment starts at the right edge and travels left at
 * `(screenWidth + textWidth) / duration`. Reusing a lane is safe when two conditions
 * hold against the comment already in it:
 *
 * 1. Its tail has fully entered the screen — otherwise the new comment would be
 *    drawn on top of a comment that is still emerging from the edge.
 * 2. The new comment needs at least as long to cross the screen as the old one has
 *    left — otherwise the new one, which may be wider and therefore faster, catches
 *    up from behind.
 *
 * The second condition is conservative rather than exact: it guarantees no overlap
 * for equal or narrower new comments, and the unit tests check the result by
 * simulating positions over time instead of trusting the algebra.
 *
 * This function is deliberately self-contained (no imports, no module state) because
 * the player page embeds its compiled source: one implementation, tested here, run
 * in the browser.
 */

export interface LaneRequest {
  /** Caller-defined id, echoed back in the result. */
  readonly index: number;
  readonly timeMs: number;
  /** Rendered text width in pixels. */
  readonly width: number;
  readonly kind: "scroll" | "top" | "bottom";
}

export interface LaneOptions {
  readonly screenWidth: number;
  /** Number of usable rows, already reduced by the occupancy setting. */
  readonly laneCount: number;
  readonly scrollDurationMs: number;
  readonly fixedDurationMs: number;
  /** Horizontal breathing room between two comments in one lane, in pixels. */
  readonly gap: number;
}

export interface LaneResult {
  readonly index: number;
  /** Row index, or -1 when no row was free and the comment was dropped. */
  readonly lane: number;
  readonly startMs: number;
  readonly durationMs: number;
  /** Pixels per second; 0 for pinned comments. */
  readonly speed: number;
}

interface ScrollState {
  readonly startMs: number;
  readonly width: number;
  readonly speed: number;
  readonly durationMs: number;
}

/**
 * Assign a lane to every request, in time order.
 *
 * Requests must be sorted by `timeMs`; the caller sorts once. Comments that find no
 * free lane are dropped (`lane: -1`) rather than stacked on top of each other, which
 * is what keeps a busy scene readable.
 *
 * `scrollFits` lives inside this function on purpose: the player page embeds this
 * function's source, and a helper outside the closure would not travel with it.
 */
export function assignLanes(requests: readonly LaneRequest[], options: LaneOptions): LaneResult[] {
  const fits = (state: ScrollState, timeMs: number, nextSpeed: number, screenWidth: number, gap: number): boolean => {
    const elapsedSeconds = (timeMs - state.startMs) / 1000;
    if (elapsedSeconds < 0) return false;

    // 1. The old comment's tail must have cleared the right edge.
    const tailClear = state.width / state.speed;
    if (elapsedSeconds < tailClear + gap / state.speed) return false;

    // 2. By the time the old comment leaves, the new one must not have reached the
    //    left edge — otherwise a wider (and therefore faster) comment overtakes it.
    //    Derived from the two constant-speed trajectories: the gap closes linearly
    //    and stays non-negative until the old comment exits exactly when
    //    (oldExit - newStart) <= screenWidth / newSpeed.
    const oldExitAt = (state.startMs + state.durationMs) / 1000;
    const oldRemaining = oldExitAt - timeMs / 1000;
    return oldRemaining <= screenWidth / nextSpeed;
  };

  const laneCount = Math.max(0, Math.floor(options.laneCount));
  // Top and bottom comments sit at opposite edges, so they may share a row index;
  // scrolling comments must avoid both.
  interface LaneState {
    scroll: ScrollState | null;
    top: Array<{ start: number; end: number }>;
    bottom: Array<{ start: number; end: number }>;
  }
  const lanes: LaneState[] = [];
  for (let lane = 0; lane < laneCount; lane += 1) lanes.push({ scroll: null, top: [], bottom: [] });
  const results: LaneResult[] = [];

  const busy = (state: LaneState, which: "top" | "bottom" | "any", from: number, to: number): boolean => {
    const slots = which === "any" ? state.top.concat(state.bottom) : which === "top" ? state.top : state.bottom;
    return slots.some((slot) => from < slot.end && to > slot.start);
  };

  for (const request of requests) {
    // One track system, not two: a pinned comment occupies its row for its whole
    // duration, so a scrolling comment must route around it and vice versa.
    if (request.kind === "scroll") {
      const speed = (options.screenWidth + request.width) / (options.scrollDurationMs / 1000);
      const until = request.timeMs + options.scrollDurationMs;
      let chosen = -1;
      for (let lane = 0; lane < laneCount; lane += 1) {
        const state = lanes[lane];
        if (state === undefined) continue;
        if (state.scroll !== null && !fits(state.scroll, request.timeMs, speed, options.screenWidth, options.gap)) {
          continue;
        }
        if (busy(state, "any", request.timeMs, until)) continue;
        chosen = lane;
        break;
      }
      if (chosen >= 0) {
        const state = lanes[chosen];
        if (state !== undefined) {
          state.scroll = {
            startMs: request.timeMs,
            width: request.width,
            speed,
            durationMs: options.scrollDurationMs,
          };
        }
      }
      results.push({
        index: request.index,
        lane: chosen,
        startMs: request.timeMs,
        durationMs: options.scrollDurationMs,
        speed: chosen >= 0 ? speed : 0,
      });
      continue;
    }

    const until = request.timeMs + options.fixedDurationMs;
    let chosen = -1;
    for (let lane = 0; lane < laneCount; lane += 1) {
      const state = lanes[lane];
      if (state === undefined) continue;
      // A scrolling comment already on its way through this row blocks a pinned one
      // until it has left the screen.
      if (state.scroll !== null && state.scroll.startMs + state.scroll.durationMs > request.timeMs) continue;
      if (busy(state, request.kind, request.timeMs, until)) continue;
      chosen = lane;
      break;
    }
    if (chosen >= 0) {
      const state = lanes[chosen];
      if (state !== undefined) (request.kind === "top" ? state.top : state.bottom).push({ start: request.timeMs, end: until });
    }
    results.push({
      index: request.index,
      lane: chosen,
      startMs: request.timeMs,
      durationMs: options.fixedDurationMs,
      speed: 0,
    });
  }

  return results;
}
