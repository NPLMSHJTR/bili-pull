/**
 * Library entry point. The CLI is a thin shell over these exports.
 */

export { BiliApi, parseVideoId, FNVAL_ALL } from "./api.js";
export type { VideoId } from "./api.js";
export {
  account,
  clearCookies,
  cookieFile,
  createChallenge,
  loadCookies,
  pollOnce,
  saveCookies,
  waitForLogin,
} from "./auth.js";
export type { Account, Challenge, LoginPhase, PollResult } from "./auth.js";
export { asPage, fetchBangumiPlayUrl, fetchSeason } from "./bangumi.js";
export type { Episode, Season } from "./bangumi.js";
export { applyCdn, parseCdnPlan, replaceHost, resolveCdn, UPOS_HOSTS } from "./cdn.js";
export type { CdnPlan } from "./cdn.js";
export { decodeEntities, inflatePayload, parseDanmaku, parseDanmakuSegment, summarize, toAss } from "./danmaku.js";
export type { AssOptions, DanmakuItem, DanmakuStats } from "./danmaku.js";
export { download, planRanges, probe } from "./download.js";
export type { DownloadOptions, DownloadResult, Progress } from "./download.js";
export { BiliError, CancelledError, StatusError, TransportError, describeError, isRetryable } from "./errors.js";
export { humanBytes, humanDuration, safeFileName } from "./format.js";
export { HttpClient, RateGate } from "./http.js";
export type { EnvelopeResult, HttpClientOptions, RequestOptions, RetryInfo } from "./http.js";
export { liveStream, parsePlaylist, record, roomInfo } from "./live.js";
export type { HlsSegment, LiveQuality, LiveStream, Playlist, RecordOptions, RecordResult, RoomInfo } from "./live.js";
export { ffmpegVersion, manualCommand, mux, remux } from "./mux.js";
export {
  availability,
  codecOf,
  labelFor,
  pickAudio,
  pickVideo,
  resolveCodec,
  resolveQuality,
  urlsOf,
} from "./playurl.js";
export type { Availability, Codec, PickOptions } from "./playurl.js";
export { playerHtml } from "./player.js";
export { isAllowed, startServer } from "./server.js";
export type { RunningServer, ServerOptions } from "./server.js";
export { readFields, readVarint } from "./protobuf.js";
export type { ProtoField } from "./protobuf.js";
export { cuesToAss, toSrt } from "./subtitle.js";
export type { Cue } from "./subtitle.js";
export { describeTarget, parseTarget } from "./targets.js";
export type { Target } from "./targets.js";
export { MIXIN_KEY_TAB, keysFromNav, loadKeys, mixinKey, signQuery } from "./wbi.js";
export type { KeyCache, WbiKeys } from "./wbi.js";
export type { DashAudio, DashStream, PlayUrl, SubtitleEntry, VideoInfo } from "./types.js";
