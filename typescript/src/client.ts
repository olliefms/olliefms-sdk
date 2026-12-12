import { staticToken, type TokenProvider } from "./auth/provider.js";
import { OllieApiError, OllieNetworkError, OllieTimeoutError } from "./errors.js";
import { createApi, OPERATIONS, type OperationId } from "./generated/operations.js";
import type { CallInput, Item, RequestOptions, Result, RetryPolicy, Transport } from "./types.js";
import { documentForm } from "./upload.js";

export interface ClientOptions {
  /** The server's base URL, such as https://fleet.example.com. */
  baseUrl: string;
  /** A token provider, or a fixed bearer token. Omit for public calls only. */
  auth?: TokenProvider | string;
  /** A fetch to use instead of the global one (proxies, tests, polyfills). */
  fetch?: typeof fetch;
  /** Per-attempt timeout in milliseconds. Default 30000. */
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

function retryAfterMs(res: Response): number | undefined {
  const h = res.headers.get("retry-after");
  if (!h) return undefined;
  const secs = Number(h);
  if (Number.isFinite(secs)) return Math.max(0, secs * 1000);
  const at = Date.parse(h);
  return Number.isNaN(at) ? undefined : Math.max(0, at - Date.now());
}

function backoffMs(policy: RetryPolicy, attempt: number): number {
  const exp = policy.baseDelayMs * 2 ** (attempt - 1);
  return Math.min(policy.maxDelayMs, exp / 2 + Math.random() * (exp / 2));
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(signal?.reason);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function appendQuery(url: URL, query: object | undefined) {
  if (!query) return;
  for (const [k, v] of Object.entries(query)) {
    if (v === undefined || v === null) continue;
    for (const item of Array.isArray(v) ? v : [v]) url.searchParams.append(k, String(item));
  }
}

async function readError(id: string, res: Response): Promise<OllieApiError> {
  const text = await res.text().catch(() => "");
  let body: unknown = text;
  try {
    body = text ? JSON.parse(text) : undefined;
  } catch {}
  return new OllieApiError(id, res.status, body);
}

/** The low-level client: builds, signs, sends and retries one server operation. */
export class OllieTransport implements Transport {
  private readonly baseUrl: string;
  private readonly auth: TokenProvider | undefined;
  private readonly doFetch: typeof fetch;

  constructor(private readonly options: ClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.auth = typeof options.auth === "string" ? staticToken(options.auth) : options.auth;
    this.doFetch = options.fetch ?? ((...args) => globalThis.fetch(...args));
  }

  /** The URL of an operation, with its path parameters filled in. */
  url(id: OperationId, input: CallInput = {}): URL {
    const meta = OPERATIONS[id] as Meta;
    const path = meta.path.replace(/\{(\w+)\}/g, (_, name: string) => {
      const v = input.path?.[name];
      if (v === undefined) throw new TypeError(`${id}: missing path parameter ${name}`);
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
    const idempotencyKey =
      meta.idempotent && meta.method !== "GET" ? (options.idempotencyKey ?? crypto.randomUUID()) : undefined;
    const canRetry = meta.method === "GET" || idempotencyKey !== undefined || meta.retrySafe;
    const timeoutMs = options.timeoutMs ?? this.options.timeoutMs ?? 30_000;

    let reauthed = false;
    for (let attempt = 1; ; attempt++) {
      const headers: Record<string, string> = { accept: "application/json, application/problem+json" };
      Object.assign(headers, this.options.headers, options.headers);
      if (idempotencyKey) headers["idempotency-key"] = idempotencyKey;
      if (!meta.public && this.auth) {
        headers.authorization = `Bearer ${await this.auth.getToken(options.signal)}`;
      }
      let body: BodyInit | undefined;
      if (input.multipart) {
        body = documentForm(input.multipart);
      } else if (input.body !== undefined) {
        headers["content-type"] = "application/json";
        body = JSON.stringify(input.body);
      }

      const timeout = AbortSignal.timeout(timeoutMs);
      const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
      let res: Response;
      try {
        res = await this.doFetch(url, { method: meta.method, headers, ...(body ? { body } : {}), signal });
      } catch (err) {
        if (options.signal?.aborted) throw options.signal.reason;
        const failure = timeout.aborted
          ? new OllieTimeoutError(id, timeoutMs)
          : new OllieNetworkError(id, { cause: err });
        if (canRetry && attempt < policy.maxAttempts) {
          await sleep(backoffMs(policy, attempt), options.signal);
          continue;
        }
        throw failure;
      }

      if (res.status === 401 && !reauthed && !meta.public && this.auth?.invalidate) {
        // The token was refused: drop it, get a fresh one, and try once more.
        reauthed = true;
        this.auth.invalidate();
        await res.body?.cancel();
        attempt--;
        continue;
      }

      const retryable =
        RETRY_STATUS.has(res.status) ||
        (res.status === 409 && idempotencyKey !== undefined && (await isInProgress(res)));
      if (retryable && canRetry && attempt < policy.maxAttempts) {
        const wait = Math.min(policy.maxDelayMs, retryAfterMs(res) ?? backoffMs(policy, attempt));
        await res.body?.cancel().catch(() => {});
        await sleep(wait, options.signal);
        continue;
      }

      if (!res.ok) throw await readError(id, res);
      if (meta.response === "binary") return res as Result<K>;
      if (res.status === 204 || meta.response === "empty") {
        await res.body?.cancel();
        return undefined as Result<K>;
      }
      return (await res.json()) as Result<K>;
    }
  }

  async *paginate<K extends OperationId>(
    id: K,
    input: CallInput,
    options?: RequestOptions,
  ): AsyncIterable<Item<K>> {
    let cursor: string | undefined;
    do {
      const query = { ...input.query, ...(cursor ? { cursor } : {}) };
      const page = (await this.call(id, { ...input, query }, options)) as {
        items: Item<K>[];
        nextCursor: string | null;
      };
      yield* page.items;
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
  }
}

// A 409 for the same Idempotency-Key still running elsewhere is worth waiting
// out; any other 409 is a real conflict. Reads a clone so the body stays
// readable for the error.
async function isInProgress(res: Response): Promise<boolean> {
  try {
    const body = (await res.clone().json()) as { type?: string };
    return typeof body.type === "string" && body.type.endsWith("/idempotency-in-progress");
  } catch {
    return false;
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
