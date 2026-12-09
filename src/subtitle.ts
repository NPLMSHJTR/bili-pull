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

function assTime(seconds: number): string {
  const clamped = Math.max(0, seconds);
  const hours = Math.floor(clamped / 3600);
  const minutes = Math.floor((clamped % 3600) / 60);
  const secs = clamped % 60;
  return `${String(hours)}:${String(minutes).padStart(2, "0")}:${secs.toFixed(2).padStart(5, "0")}`;
}

/** Subtitle cues as an ASS file, matching the reference client's output shape. */
export function cuesToAss(cues: readonly Cue[], fontName = "Arial", fontSize = 20): string {
  const header = [
    "[Script Info]",
    "ScriptType: v4.00+",
    "WrapStyle: 2",
    "",
    "[V4+ Styles]",
    "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, " +
      "Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, " +
      "Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
    `Style: Default,${fontName},${String(fontSize)},&H00FFFFFF,&H000000FF,&H00000000,&H00000000,` +
      "0,0,0,0,100,100,0,0,1,2,2,2,10,10,10,1",
    "",
    "[Events]",
    "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
  ];
  const lines = cues
    .filter((cue) => cue.content.trim() !== "")
    .map((cue) => {
      const text = cue.content.trim().replace(/\r?\n/g, "\\N").replace(/[{}]/g, "");
      const end = Math.max(cue.to, cue.from + 0.001);
      return `Dialogue: 0,${assTime(cue.from)},${assTime(end)},Default,,0,0,0,,${text}`;
    });
  return `${[...header, ...lines].join("\n")}\n`;
}
