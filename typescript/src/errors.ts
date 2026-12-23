const PROBLEM_BASE = "https://olliefms.org/problems/";

/** Base class of every error the SDK throws. */
export class OllieError extends Error {
  override name = "OllieError";
}

/** One field the server refused, by its path in the body or query, such as `stops.0.facilityId`. */
export interface FieldError {
  path: string;
  message: string;
}

function fieldErrors(given: unknown): FieldError[] {
  if (!Array.isArray(given)) return [];
  return given.flatMap((e: { path?: unknown; message?: unknown } | null) =>
    typeof e?.path === "string" && typeof e.message === "string"
      ? [{ path: e.path, message: e.message }]
      : [],
  );
}

/** A problem type without the https://olliefms.org/problems/ prefix. */
const shortCode = (type: string) => (type.startsWith(PROBLEM_BASE) ? type.slice(PROBLEM_BASE.length) : type);

/** The short code of a problem document, as `OllieApiError.code`; undefined for any other answer. */
export function problemCode(res: Response, body: unknown): string | undefined {
  if (!/^application\/problem\+json\b/i.test(res.headers.get("content-type") ?? "")) return undefined;
  const type = (body as { type?: unknown } | null | undefined)?.type;
  return typeof type === "string" ? shortCode(type) : undefined;
}

/** The server answered with an error status (an RFC 9457 problem document when it has one). */
export class OllieApiError extends OllieError {
  override name = "OllieApiError";
  /** HTTP status. */
  readonly status: number;
  /**
   * The problem's short code, such as `insufficient_scope`, `not-found`,
   * `idempotency-mismatch`: the problem type without the
   * https://olliefms.org/problems/ prefix.
   */
  readonly code: string;
  /** The full problem type URI, when the server sent one. */
  readonly type: string | undefined;
  readonly title: string | undefined;
  readonly detail: string | undefined;
  /** Which fields were refused, for a `validation` error: show each beside its input. */
  readonly fields: FieldError[];
  /** The parsed problem document, or the raw text when it was not JSON. */
  readonly body: unknown;
  readonly operationId: string;
  /** How long the server asked to wait before trying again (Retry-After), when it did. */
  readonly retryAfterMs: number | undefined;

  constructor(operationId: string, status: number, body: unknown, retryAfterMs?: number) {
    const problem = (typeof body === "object" && body !== null ? body : {}) as Record<string, unknown>;
    const type = typeof problem.type === "string" ? problem.type : undefined;
    const title = typeof problem.title === "string" ? problem.title : undefined;
    const detail = typeof problem.detail === "string" ? problem.detail : undefined;
    const fields = fieldErrors(problem.errors);
    const named = fields.map((f) => `${f.path}: ${f.message}`).join("; ");
    super(`${operationId}: ${status} ${detail ?? title ?? "request failed"}${named && ` (${named})`}`);
    this.fields = fields;
    this.operationId = operationId;
    this.retryAfterMs = retryAfterMs;
    this.status = status;
    this.type = type;
    this.title = title;
    this.detail = detail;
    this.body = body;
    this.code = type === undefined ? `http-${status}` : shortCode(type);
  }
}

/** A response's Retry-After, in milliseconds from now. */
export function retryAfterMs(res: Response): number | undefined {
  const h = res.headers.get("retry-after");
  if (!h) return undefined;
  const secs = Number(h);
  if (Number.isFinite(secs)) return Math.max(0, secs * 1000);
  const at = Date.parse(h);
  return Number.isNaN(at) ? undefined : Math.max(0, at - Date.now());
}

/** The request never got an answer: DNS, connection, TLS, or a reset. */
export class OllieNetworkError extends OllieError {
  override name = "OllieNetworkError";
  constructor(
    readonly operationId: string,
    options: { cause: unknown },
  ) {
    super(`${operationId}: network error`, options);
  }
}

/** The request took longer than its timeout. */
export class OllieTimeoutError extends OllieError {
  override name = "OllieTimeoutError";
  constructor(
    readonly operationId: string,
    readonly timeoutMs: number,
  ) {
    super(`${operationId}: no answer within ${timeoutMs} ms`);
  }
}

/** Getting or refreshing a token failed. */
export class OllieAuthError extends OllieError {
  override name = "OllieAuthError";
  constructor(
    message: string,
    readonly status?: number,
    readonly body?: unknown,
    /**
     * The OAuth error code, such as `invalid_grant` or `access_denied`;
     * `signed_out` when there is nothing to renew. For a truck device's unlock,
     * the problem's code, such as `company-closed`.
     */
    readonly code?: string,
  ) {
    super(message);
  }

  /** The user's sign-in is over: only signing in again helps. */
  get signedOut(): boolean {
    return this.code === "signed_out" || this.code === "invalid_grant";
  }
}

/** A webhook call that must not be trusted: a bad signature, a missing header, or a stale timestamp. */
export class OllieWebhookError extends OllieError {
  override name = "OllieWebhookError";
}
