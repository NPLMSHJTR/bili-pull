/**
 * The HTTP layer: a gate, one retry loop, and nothing clever.
 *
 * Three deliberate choices.
 *
 * **Serialised, not pooled.** `RateGate` hands out one request per interval no
 * matter how many callers are queued. Parallel downloads therefore cannot raise
 * the request rate; they only fill the gaps. Politeness is a property of the gate,
 * not of the caller's discipline.
 *
 * **Retry decides from the error type.** `isRetryable` lives in `errors.ts`, and
 * this loop only asks it. A deleted video (-404) is not backpressure; risk control
 * (-412) is.
 *
 * **Fetch and parse share one attempt.** The body can carry the failure: Bilibili
 * returns HTTP 200 with `code: -412` when it wants you to slow down. Parsing
 * outside the retry loop would make that unretryable, so `request()` takes a
 * parser and treats a retryable body code exactly like a 503.
 */

import { BiliError, RETRYABLE_CODES, StatusError, TransportError, describeError, isRetryable } from "./errors.js";

export interface HttpClientOptions {
  /** Minimum spacing between two outgoing requests, in milliseconds. */
  readonly minIntervalMs?: number;
  /** Total attempts per request, including the first. */
  readonly attempts?: number;
  /** Base for exponential backoff, in milliseconds. */
  readonly backoffBaseMs?: number;
  /** Upper bound for a single backoff sleep, in milliseconds. */
  readonly backoffCapMs?: number;
  /** `Cookie` header value used for logged-in calls. */
  readonly cookie?: string;
  readonly userAgent?: string;
  readonly referer?: string;
  /** Per-request timeout, in milliseconds. */
  readonly timeoutMs?: number;
  /** Called once per retry, useful for CLI feedback. */
  readonly onRetry?: (info: RetryInfo) => void;
  /** Injectable jitter for deterministic tests. */
  readonly random?: () => number;
}

export interface EnvelopeResult<T> {
  readonly code: number;
  readonly message: string;
  readonly data: T | undefined;
  /** The whole parsed body, for endpoints that nest under `result` instead. */
  readonly raw: Record<string, unknown>;
}

export interface RetryInfo {
  readonly url: string;
  readonly attempt: number;
  readonly delayMs: number;
  readonly reason: string;
}

export interface RequestOptions {
  readonly signal?: AbortSignal;
  /** Extra headers, e.g. a `Range` header for chunked downloads. */
  readonly headers?: Readonly<Record<string, string>>;
}

const DEFAULT_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

/** One request per interval, strictly ordered. */
export class RateGate {
  private nextAt = 0;
  private tail: Promise<void> = Promise.resolve();

  constructor(private readonly intervalMs: number) {}

  acquire(signal?: AbortSignal): Promise<void> {
    const ticket = this.tail.then(async () => {
      const wait = Math.max(0, this.nextAt - Date.now());
      if (wait > 0) await sleep(wait, signal);
      const now = Date.now();
      this.nextAt = Math.max(now, this.nextAt) + this.intervalMs;
    });
    this.tail = ticket.then(
      () => undefined,
      () => undefined,
    );
    return ticket;
  }
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(signal.reason instanceof Error ? signal.reason : new Error("aborted"));
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal?.reason instanceof Error ? signal.reason : new Error("aborted"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export class HttpClient {
  readonly gate: RateGate;
  private readonly attempts: number;
  private readonly backoffBaseMs: number;
  private readonly backoffCapMs: number;
  private readonly cookie: string | undefined;
  private readonly userAgent: string;
  private readonly referer: string;
  private readonly timeoutMs: number;
  private readonly onRetry: ((info: RetryInfo) => void) | undefined;
  private readonly random: () => number;

  constructor(options: HttpClientOptions = {}) {
    this.gate = new RateGate(options.minIntervalMs ?? 350);
    this.attempts = options.attempts ?? 4;
    this.backoffBaseMs = options.backoffBaseMs ?? 800;
    this.backoffCapMs = options.backoffCapMs ?? 15000;
    this.cookie = options.cookie;
    this.userAgent = options.userAgent ?? DEFAULT_UA;
    this.referer = options.referer ?? "https://www.bilibili.com/";
    this.timeoutMs = options.timeoutMs ?? 20000;
    this.onRetry = options.onRetry;
    this.random = options.random ?? Math.random;
  }

  /** Run one request through the gate, retrying failures the error type allows. */
  async request<T>(
    url: string,
    parse: (response: Response) => Promise<T>,
    options: RequestOptions = {},
  ): Promise<T> {
    let lastError: unknown;

    for (let attempt = 1; attempt <= this.attempts; attempt += 1) {
      await this.gate.acquire(options.signal);
      try {
        const response = await this.once(url, options);
        return await parse(response);
      } catch (error) {
        lastError = error;
        if (!isRetryable(error) || attempt >= this.attempts) throw error;
        const ceiling = Math.min(this.backoffCapMs, this.backoffBaseMs * 2 ** (attempt - 1));
        const delayMs = Math.round(this.random() * ceiling);
        this.onRetry?.({ url, attempt, delayMs, reason: describeError(error) });
        await sleep(delayMs, options.signal);
      }
    }

    throw lastError instanceof Error ? lastError : new Error("request failed");
  }

  /**
   * Read the envelope without judging the code.
   *
   * Some endpoints answer with a non-zero code *and* useful data: `nav` says
   * `-101` ("not logged in") while still delivering the WBI keys. Retryable codes
   * still throw, so `request()` handles backpressure; every other code is handed
   * back to the caller to interpret.
   */
  async getEnvelope<T>(url: string, options: RequestOptions = {}): Promise<EnvelopeResult<T>> {
    return this.request(url, async (response) => {
      const text = await response.text();
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new TransportError(`response from ${url} was not JSON`);
      }
      if (typeof parsed !== "object" || parsed === null) {
        throw new TransportError(`response from ${url} was not an object`);
      }
      const envelope = parsed as { code?: unknown; message?: unknown; msg?: unknown; data?: unknown };
      const code = typeof envelope.code === "number" ? envelope.code : 0;
      const message = typeof envelope.message === "string" ? envelope.message : String(envelope.msg ?? "");
      if (RETRYABLE_CODES.has(code)) throw new BiliError(code, message, url);
      return {
        code,
        message,
        data: envelope.data as T | undefined,
        raw: parsed as Record<string, unknown>,
      };
    }, options);
  }

  async getJson<T>(url: string, options: RequestOptions = {}): Promise<T> {
    const envelope = await this.getEnvelope<T>(url, options);
    if (envelope.code !== 0) throw new BiliError(envelope.code, envelope.message, url);
    return envelope.data as T;
  }

  async getText(url: string, options: RequestOptions = {}): Promise<string> {
    return this.request(url, (response) => response.text(), options);
  }

  async getBytes(url: string, options: RequestOptions = {}): Promise<Uint8Array> {
    return this.request(url, async (response) => new Uint8Array(await response.arrayBuffer()), options);
  }

  /** Hand back a live response; the caller owns the body stream. */
  async getResponse(url: string, options: RequestOptions = {}): Promise<Response> {
    return this.request(url, async (response) => response, options);
  }

  private async once(url: string, options: RequestOptions): Promise<Response> {
    const headers: Record<string, string> = {
      "User-Agent": this.userAgent,
      Referer: this.referer,
      Accept: "application/json, text/plain, */*",
      "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.6",
      ...options.headers,
    };
    if (this.cookie !== undefined && this.cookie !== "") headers.Cookie = this.cookie;

    const timeout = AbortSignal.timeout(this.timeoutMs);
    const signal = options.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout]);

    let response: Response;
    try {
      response = await fetch(url, { headers, signal, redirect: "follow" });
    } catch (error) {
      throw new TransportError(describeError(error), error);
    }
    if (!response.ok) {
      // Drain the body so the socket is released before any retry.
      await response.arrayBuffer().catch(() => undefined);
      throw new StatusError(response.status, url);
    }
    return response;
  }
}
