/**
 * Optional mux step.
 *
 * The reference project this tool was written against ships two five-megabyte
 * ffmpeg binaries inside the repository. That trade is bad: the binaries go stale,
 * only two platforms are covered, and every clone pays for them whether or not the
 * user ever muxes. This module instead *detects* a system ffmpeg, and when there is
 * none it prints the exact command to run later. The download still succeeds —
 * muxing is a convenience, not a prerequisite.
 */

import { spawnSync } from "node:child_process";

export interface MuxResult {
  readonly ok: boolean;
  readonly message: string;
}

export function ffmpegVersion(): string | undefined {
  const probe = spawnSync("ffmpeg", ["-version"], { encoding: "utf8", timeout: 5000 });
  if (probe.error !== undefined || probe.status !== 0) return undefined;
  const first = (probe.stdout ?? "").split("\n")[0] ?? "";
  return first.replace(/^ffmpeg version\s*/i, "").trim() || "unknown";
}

export function manualCommand(video: string, audio: string, output: string): string {
  const quote = (value: string): string => (/[\s"]/.test(value) ? `"${value.replace(/"/g, '\\"')}"` : value);
  return `ffmpeg -y -i ${quote(video)} -i ${quote(audio)} -c copy ${quote(output)}`;
}

export function mux(video: string, audio: string, output: string): MuxResult {
  const result = spawnSync(
    "ffmpeg",
    ["-hide_banner", "-loglevel", "error", "-y", "-i", video, "-i", audio, "-c", "copy", output],
    { encoding: "utf8", timeout: 600000 },
  );
  if (result.error !== undefined) {
    return { ok: false, message: `ffmpeg could not be started: ${result.error.message}` };
  }
  if (result.status !== 0) {
    const detail = (result.stderr ?? "").trim().split("\n").slice(-3).join(" ");
    return { ok: false, message: `ffmpeg exited ${result.status}: ${detail}` };
  }
  return { ok: true, message: output };
}

/** Single-input remux, e.g. `.m4s` to `.mp4` without re-encoding. */
export function remux(source: string, target: string): MuxResult {
  const result = spawnSync(
    "ffmpeg",
    ["-hide_banner", "-loglevel", "error", "-y", "-i", source, "-c", "copy", target],
    { encoding: "utf8", timeout: 600000 },
  );
  if (result.error !== undefined) return { ok: false, message: `ffmpeg could not be started: ${result.error.message}` };
  if (result.status !== 0) {
    const detail = (result.stderr ?? "").trim().split("\n").slice(-3).join(" ");
    return { ok: false, message: `ffmpeg exited ${String(result.status)}: ${detail}` };
  }
  return { ok: true, message: target };
}
