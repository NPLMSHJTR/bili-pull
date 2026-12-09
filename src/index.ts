/**
 * Library entry point. The CLI is a thin shell over these exports.
 */

export { BiliApi, parseVideoId, FNVAL_ALL } from "./api.js";
export type { VideoId } from "./api.js";
export { download, planRanges, probe } from "./download.js";
export type { DownloadOptions, DownloadResult, Progress } from "./download.js";
export { BiliError, CancelledError, StatusError, TransportError, describeError, isRetryable } from "./errors.js";
export { humanBytes, humanDuration, safeFileName } from "./format.js";
export { HttpClient, RateGate } from "./http.js";
export type { HttpClientOptions, RequestOptions, RetryInfo } from "./http.js";
export { decodeEntities, inflatePayload, parseDanmaku, summarize, toAss } from "./danmaku.js";
export type { AssOptions, DanmakuItem, DanmakuStats } from "./danmaku.js";
export { ffmpegVersion, manualCommand, mux } from "./mux.js";
export { availability, codecOf, labelFor, pickAudio, pickVideo, resolveCodec, resolveQuality, urlsOf } from "./playurl.js";
export type { Availability, Codec, PickOptions } from "./playurl.js";
export { toSrt } from "./subtitle.js";
export type { Cue } from "./subtitle.js";
export { MIXIN_KEY_TAB, keysFromNav, loadKeys, mixinKey, signQuery } from "./wbi.js";
export type { KeyCache, WbiKeys } from "./wbi.js";
export type { DashAudio, DashStream, PlayUrl, SubtitleEntry, VideoInfo } from "./types.js";
