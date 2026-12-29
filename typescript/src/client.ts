import { staticToken, type TokenProvider } from "./auth/provider.js";
import { OllieApiError, OllieNetworkError, OllieTimeoutError, retryAfterMs } from "./errors.js";
import { createApi, OPERATIONS, type OperationId } from "./generated/operations.js";
import { type StreamItem, type StreamOptions, streamEvents } from "./streams.js";
import type { CallInput, Item, RequestOptions, Result, RetryPolicy, Transport } from "./types.js";
import { documentForm, fileBody } from "./upload.js";
import { attemptSignal, sleep, trimSlashes, uuid } from "./util.js";

export interface ClientOptions {
  /** The server's base URL, such as https://fleet.example.com. */
  baseUrl: string;
  /** A token provider, or a fixed bearer token. Omit for public calls only. */
  auth?: TokenProvider | string;
  /** A fetch to use instead of the global one (proxies, tests, polyfills). */
  fetch?: typeof fetch;
  /** Per-attempt timeout in milliseconds. Default 30000, or 300000 for a file upload. */
  timeoutMs?: number;
  /** Retry policy, or false to never retry. */
  retry?: Partial<RetryPolicy> | false;
  /** Headers sent on every request. */
  headers?: Record<string, string>;
}

const DEFAULT_RETRY: RetryPolicy = { maxAttempts: 3, baseDelayMs: 300, maxDelayMs: 10_000 };
const RETRY_STATUS = new Set([429, 502, 503, 504]);

type Meta = {
  method: string;
  path: string;
  body: string;
  response: string;
  idempotent: boolean;
  retrySafe: boolean;
  public: boolean;
};

function retryPolicy(client: ClientOptions["retry"], call: RequestOptions["retry"]): RetryPolicy {
  if (client === false || call === false) return { ...DEFAULT_RETRY, maxAttempts: 1 };
  return { ...DEFAULT_RETRY, ...client, ...call };
}

function backoffMs(policy: RetryPolicy, attempt: number): number {
  const exp = policy.baseDelayMs * 2 ** (attempt - 1);
  return Math.min(policy.maxDelayMs, exp / 2 + Math.random() * (exp / 2));
}

function appendQuery(url: URL, query: object | undefined) {
  if (!query) return;
  for (const [k, v] of Object.entries(query)) {
    if (v === undefined || v === null) continue;
    // An empty list goes out empty, for the server to refuse: left out, it would match everything.
    for (const item of Array.isArray(v) ? (v.length ? v : [""]) : [v])
      url.searchParams.append(k, String(item));
  }
}

async function readError(id: string, res: Response): Promise<OllieApiError> {
  const text = await res.text().catch(() => "");
  let body: unknown = text;
  try {
    body = text ? JSON.parse(text) : undefined;
  } catch {}
  return new OllieApiError(id, res.status, body, retryAfterMs(res));
}

/** The low-level client: builds, signs, sends and retries one server operation. */
export class OllieTransport implements Transport {
  private readonly baseUrl: string;
  private readonly auth: TokenProvider | undefined;
  private readonly doFetch: typeof fetch;

  constructor(private readonly options: ClientOptions) {
    this.baseUrl = trimSlashes(options.baseUrl);
    this.auth = typeof options.auth === "string" ? staticToken(options.auth) : options.auth;
    this.doFetch = options.fetch ?? ((...args) => globalThis.fetch(...args));
  }

  /** The URL of an operation, with its path parameters filled in. */
  url(id: OperationId, input: CallInput = {}): URL {
    const meta = OPERATIONS[id] as Meta;
    const path = meta.path.replace(/\{(\w+)\}/g, (_, name: string) => {
      const v = input.path?.[name];
      if (v === undefined) throw new TypeError(`${id}: missing path parameter ${name}`);
      // Encoding leaves dots alone, and a URL resolves them: "..", from a link or
      // an input, would reach another operation.
      if (/^\.{0,2}$/.test(String(v))) throw new TypeError(`${id}: "${v}" cannot be a ${name}`);
      return encodeURIComponent(String(v));
    });
    const url = new URL(this.baseUrl + path);
    appendQuery(url, input.query);
    return url;
  }

  async call<K extends OperationId>(
    id: K,
    input: CallInput,
    options: RequestOptions = {},
  ): Promise<Result<K>> {
    const meta = OPERATIONS[id] as Meta;
    const url = this.url(id, input);
    const policy = retryPolicy(this.options.retry, options.retry);
    // Dropping it quietly would leave a caller believing a repeat is safe.
    if (options.idempotencyKey !== undefined && !meta.idempotent)
      throw new TypeError(`${id} takes no Idempotency-Key`);
    const idempotencyKey = meta.idempotent ? (options.idempotencyKey ?? uuid()) : undefined;
    const canRetry = meta.method === "GET" || idempotencyKey !== undefined || meta.retrySafe;
    const upload = input.multipart !== undefined || input.file !== undefined;
    const timeoutMs = options.timeoutMs ?? this.options.timeoutMs ?? (upload ? 300_000 : 30_000);

    let reauthed = false;
    for (let attempt = 1; ; attempt++) {
      let signed: Awaited<ReturnType<OllieTransport["headers"]>>;
      try {
        signed = await this.headers(meta, options);
      } catch (err) {
        // Nothing was sent yet, so even a write may try again.
        if (!(err instanceof OllieNetworkError) || attempt >= policy.maxAttempts) throw err;
        await sleep(backoffMs(policy, attempt), options.signal);
        continue;
      }
      const { headers, token } = signed;
      if (idempotencyKey) headers.set("idempotency-key", idempotencyKey);
      let body: BodyInit | undefined;
      if (input.multipart) {
        body = documentForm(input.multipart);
      } else if (input.file) {
        const file = fileBody(input.file);
        headers.set("content-type", file.type);
        body = file;
      } else if (input.body !== undefined) {
        headers.set("content-type", "application/json");
        body = JSON.stringify(input.body);
      }

      const limit = attemptSignal(timeoutMs, options.signal);
      let res: Response;
      let value: unknown;
      let error: OllieApiError | undefined;
      let handedOver = false;
      try {
        res = await this.doFetch(url, {
          method: meta.method,
          headers,
          ...(body !== undefined ? { body } : {}),
          signal: limit.signal,
        });
        // Read inside the attempt: an answer cut off half way is a network
        // error like any other. A file is handed over unread, for the caller to
        // stream for as long as it takes.
        if (!res.ok) error = await readError(id, res);
        else if (meta.response === "binary") handedOver = true;
        else if (meta.response === "json" && res.status !== 204) value = await res.json();
        else await res.body?.cancel();
      } catch (err) {
        if (options.signal?.aborted) throw options.signal.reason;
        const failure = limit.timedOut()
          ? new OllieTimeoutError(id, timeoutMs)
          : new OllieNetworkError(id, { cause: err });
        if (canRetry && attempt < policy.maxAttempts) {
          await sleep(backoffMs(policy, attempt), options.signal);
          continue;
        }
        throw failure;
      } finally {
        limit.clear();
        if (!handedOver) limit.detach();
      }

      if (!error) return (handedOver ? res : value) as Result<K>;

      if (res.status === 401 && !reauthed && token !== undefined && this.auth?.invalidate) {
        // The token was refused: drop it, get a fresh one, and try once more.
        reauthed = true;
        this.auth.invalidate(token);
        attempt--;
        continue;
      }

      // A 409 for the same Idempotency-Key still running elsewhere is worth
      // waiting out; any other 409 is a real conflict.
      const retryable =
        RETRY_STATUS.has(res.status) || (res.status === 409 && error.code === "idempotency-in-progress");
      const wait = error.retryAfterMs ?? backoffMs(policy, attempt);
      // Told to wait longer than the policy allows, trying sooner is pointless.
      if (!retryable || !canRetry || attempt >= policy.maxAttempts || wait > policy.maxDelayMs) throw error;
      await sleep(wait, options.signal);
    }
  }

  private async headers(meta: Meta, options: { headers?: Record<string, string>; signal?: AbortSignal }) {
    const headers = new Headers({ accept: "application/json, application/problem+json" });
    for (const given of [this.options.headers, options.headers])
      for (const [k, v] of Object.entries(given ?? {})) headers.set(k, v);
    let token: string | undefined;
    if (!meta.public && this.auth) {
      token = await this.auth.getToken(options.signal);
      headers.set("authorization", `Bearer ${token}`);
    }
    return { headers, token };
  }

  /** An event stream that reconnects and resumes until it is stopped (see StreamOptions). */
  stream<K extends OperationId>(
    id: K,
    input: CallInput,
    options: StreamOptions = {},
  ): AsyncIterableIterator<StreamItem<K>> {
    const meta = OPERATIONS[id] as Meta;
    return streamEvents<StreamItem<K>>(id, options, async (lastEventId, signal) => {
      const { headers, token } = await this.headers(meta, { ...options, signal });
      headers.set("accept", "text/event-stream");
      if (lastEventId !== undefined) headers.set("last-event-id", String(lastEventId));
      const res = await this.doFetch(this.url(id, input), {
        headers,
        cache: "no-store",
        signal,
      });
      if (res.ok) return res;
      if (res.status === 401 && token !== undefined) this.auth?.invalidate?.(token);
      throw await readError(id, res);
    });
  }

  async *paginate<K extends OperationId>(
    id: K,
    input: CallInput,
    options?: RequestOptions,
  ): AsyncIterable<Item<K>> {
    let cursor: string | undefined;
    do {
      // The server refuses an offset beside a cursor.
      const query = { ...input.query, ...(cursor ? { cursor, offset: undefined } : {}) };
      const page = (await this.call(id, { ...input, query }, options)) as {
        items: Item<K>[];
        nextCursor: string | null;
      };
      yield* page.items;
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
  }
}

export type OllieApi = ReturnType<typeof createApi>;

/** An OllieFMS client: `client.loads.list()`, `client.trips.update(id, patch)`, and so on. */
export type OllieClient = OllieApi & {
  /** The transport, for calling an operation by id: `client.transport.call("loads.get", { path: { id } })`. */
  readonly transport: OllieTransport;
};

export function createClient(options: ClientOptions): OllieClient {
  const transport = new OllieTransport(options);
  return Object.assign(createApi(transport), { transport });
}
