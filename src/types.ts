/**
 * Shapes of the Bilibili responses this tool actually reads.
 *
 * These are partial on purpose. The live payloads carry dozens of fields per
 * object, and declaring all of them would turn into a maintenance bill with no
 * payoff: an unread field cannot break anything. Every interface here is limited
 * to what `api.ts`, `playurl.ts` or `download.ts` touches, and each one accepts
 * the snake_case spellings the older endpoints still return.
 */

export interface Envelope<T> {
  code: number;
  message?: string;
  msg?: string;
  ttl?: number;
  data?: T;
}

export interface Owner {
  mid: number;
  name: string;
  face?: string;
}

export interface Stat {
  view: number;
  danmaku: number;
  reply: number;
  favorite: number;
  coin: number;
  share: number;
  like: number;
}

export interface PageRef {
  cid: number;
  page: number;
  part: string;
  duration: number;
}

export interface VideoInfo {
  bvid: string;
  aid: number;
  cid: number;
  title: string;
  desc?: string;
  pic?: string;
  duration: number;
  pubdate: number;
  owner: Owner;
  stat: Stat;
  pages?: PageRef[];
}

/** A single DASH representation. Both spellings appear across endpoints. */
export interface DashStream {
  id: number;
  baseUrl?: string;
  base_url?: string;
  backupUrl?: string[];
  backup_url?: string[];
  bandwidth: number;
  mimeType?: string;
  mime_type?: string;
  codecs?: string;
  width?: number;
  height?: number;
  frameRate?: string;
  frame_rate?: string;
  codecid?: number;
  segmentBase?: SegmentBaseRef;
  segment_base?: SegmentBaseRef;
}

export interface DashAudio extends DashStream {
  /** Present on Dolby and FLAC tracks. */
  audioSamplingRate?: number;
}

/** Bilibili spells these two fields both ways across endpoints. */
export interface SegmentBaseRef {
  Initialization?: string;
  initialization?: string;
  indexRange?: string;
  index_range?: string;
}

export interface Dash {
  duration: number;
  video: DashStream[];
  audio?: DashAudio[];
  dolby?: { audio?: DashAudio[] | null };
  flac?: { audio?: DashAudio | null };
}

export interface Durl {
  order: number;
  url: string;
  backup_url?: string[];
  length: number;
  size: number;
}

export interface PlayUrl {
  quality: number;
  format?: string;
  timelength: number;
  accept_quality?: number[];
  accept_description?: string[];
  support_formats?: Array<{ quality: number; new_description?: string; format?: string }>;
  dash?: Dash;
  durl?: Durl[];
}

export interface SubtitleEntry {
  id: number;
  lan: string;
  lan_doc: string;
  subtitle_url: string;
}

export interface PlayerData {
  subtitle?: { allow_submit?: boolean; list?: SubtitleEntry[] };
}

export interface SubtitleBodyItem {
  from: number;
  to: number;
  content: string;
}

export interface SubtitleBody {
  body: SubtitleBodyItem[];
}
