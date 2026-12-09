/**
 * One error type for every way a call can fail, plus the four codes that are
 * worth retrying.
 *
 * Bilibili answers almost every endpoint with HTTP 200 and puts the real status
 * in the body: -101 means "no cookie", -403 "not allowed", -404 "gone", -412
 * "risk control", -509 "rate limited". Collapsing that into one `BiliError` keeps
 * the call sites honest — a caller cannot accidentally treat a deleted video as
 * backpressure, because `retryable` is decided here and nowhere else.
 */

/** Body codes that mean "slow down and try again", not "give up". */
export const RETRYABLE_CODES: ReadonlySet<number> = new Set([-412, -504, -509, -799]);

const CODE_HINTS: Readonly<Record<number, string>> = {
  [-101]: "not logged in: pass --cookie or BILI_COOKIE to use an account",
  [-400]: "bad request: check the bvid/cid pair",
  [-403]: "access denied: the account lacks permission for this resource",
  [-404]: "no such video or resource",
  [-412]: "request blocked by risk control",
  [-509]: "rate limited by the server",
  [-799]: "requests too frequent",
  [62002]: "video is not visible (private, deleted or region-locked)",
  [62004]: "video is under review",
};

export class BiliError extends Error {
  readonly code: number;
  readonly endpoint: string;
  readonly hint: string | undefined;

  constructor(code: number, message: string, endpoint: string, hint?: string) {
    super(message === "" ? `api code ${code}` : message);
    this.name = "BiliError";
    this.code = code;
    this.endpoint = endpoint;
    this.hint = hint ?? CODE_HINTS[code];
  }

  get retryable(): boolean {
    return RETRYABLE_CODES.has(this.code);
  }
}

/** A transport-level failure (DNS, TLS, reset, timeout). Always worth a retry. */
export class TransportError extends Error {
  override readonly cause: unknown;

  constructor(message: string, cause?: unknown) {
    super(message);
    this.name = "TransportError";
    this.cause = cause;
  }

  get retryable(): boolean {
    return true;
  }
}

/** An HTTP status that was not 2xx. 429 and 5xx are worth a retry. */
export class StatusError extends Error {
  readonly status: number;
  readonly url: string;

  constructor(status: number, url: string) {
    super(`HTTP ${status} for ${url}`);
    this.name = "StatusError";
    this.status = status;
    this.url = url;
  }

  get retryable(): boolean {
    return this.status === 429 || this.status >= 500;
  }
}

export class CancelledError extends Error {
  constructor() {
    super("cancelled");
    this.name = "CancelledError";
  }
}

export function isRetryable(error: unknown): boolean {
  if (error instanceof BiliError) return error.retryable;
  if (error instanceof TransportError) return true;
  if (error instanceof StatusError) return error.retryable;
  return false;
}

export function describeError(error: unknown): string {
  if (error instanceof BiliError) {
    const suffix = error.hint === undefined ? "" : ` (${error.hint})`;
    return `[${error.code}] ${error.message}${suffix}`;
  }
  if (error instanceof StatusError) return error.message;
  if (error instanceof TransportError) return `transport error: ${error.message}`;
  if (error instanceof Error) return error.message;
  return String(error);
}
