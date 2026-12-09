/**
 * Subtitle conversion: Bilibili's JSON cue list to SRT.
 *
 * The endpoint returns `{ body: [{ from, to, content }] }` with seconds as
 * floats, so the only real work is formatting and the empty-cue case. Kept in its
 * own module because it has nothing to do with the downloader and is trivial to
 * unit test.
 */

export interface Cue {
  readonly from: number;
  readonly to: number;
  readonly content: string;
}

function srtTime(seconds: number): string {
  const clamped = Math.max(0, seconds);
  const whole = Math.floor(clamped);
  const millis = Math.round((clamped - whole) * 1000);
  const hours = Math.floor(whole / 3600);
  const minutes = Math.floor((whole % 3600) / 60);
  const secs = whole % 60;
  return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:${String(secs).padStart(
    2,
    "0",
  )},${String(millis).padStart(3, "0")}`;
}

export function toSrt(cues: readonly Cue[]): string {
  const blocks: string[] = [];
  let index = 1;
  for (const cue of cues) {
    const text = cue.content.trim();
    if (text === "") continue;
    const end = Math.max(cue.to, cue.from + 0.001);
    blocks.push(`${index}\n${srtTime(cue.from)} --> ${srtTime(end)}\n${text}\n`);
    index += 1;
  }
  return blocks.join("\n");
}
