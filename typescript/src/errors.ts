const PROBLEM_BASE = "https://olliefms.org/problems/";

/** Base class of every error the SDK throws. */
export class OllieError extends Error {
  override name = "OllieError";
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
  /** The parsed problem document, or the raw text when it was not JSON. */
  readonly body: unknown;
  readonly operationId: string;

  constructor(operationId: string, status: number, body: unknown) {
    const problem = (typeof body === "object" && body !== null ? body : {}) as Record<string, unknown>;
    const type = typeof problem.type === "string" ? problem.type : undefined;
    const title = typeof problem.title === "string" ? problem.title : undefined;
    const detail = typeof problem.detail === "string" ? problem.detail : undefined;
    super(`${operationId}: ${status} ${detail ?? title ?? "request failed"}`);
    this.operationId = operationId;
    this.status = status;
    this.type = type;
    this.title = title;
    this.detail = detail;
    this.body = body;
    this.code = type?.startsWith(PROBLEM_BASE) ? type.slice(PROBLEM_BASE.length) : (type ?? `http-${status}`);
  }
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
  ) {
    super(message);
  }
}
