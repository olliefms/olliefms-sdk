/**
 * Where the client gets its bearer token. The client asks before each request,
 * and calls `invalidate` once when the server answers 401, naming the token it
 * refused, then asks again and retries that request once.
 */
export interface TokenProvider {
  getToken(signal?: AbortSignal): Promise<string>;
  invalidate?(refused?: string): void;
}

/** A fixed token: from any identity provider, a script, or a test. */
export function staticToken(token: string): TokenProvider {
  return { getToken: async () => token };
}

export interface ExpiringToken {
  token: string;
  /** Epoch milliseconds. */
  expiresAt: number;
}

/** Refresh this long before a token expires, so a request never carries one that lapses in flight. */
export const EXPIRY_SKEW_MS = 60_000;

/**
 * Wraps a token source with caching: one fetch at a time however many
 * requests wait on it, and a new one shortly before expiry or after
 * `invalidate`. The source is told whether the last token was refused.
 */
export function cachedToken(
  fetchToken: (refused: boolean) => Promise<ExpiringToken>,
  now: () => number = Date.now,
): TokenProvider {
  let current: ExpiringToken | undefined;
  let pending: Promise<ExpiringToken> | undefined;
  let refusedLast = false;
  return {
    async getToken(signal) {
      if (current && current.expiresAt - EXPIRY_SKEW_MS > now()) return current.token;
      if (!pending) {
        const refused = refusedLast;
        pending = fetchToken(refused)
          .then((token) => {
            current = token;
            refusedLast = false;
            return token;
          })
          .finally(() => {
            pending = undefined;
          });
      }
      // The fetch is shared: a caller that gives up stops waiting, and the
      // others still get their token.
      return (await unlessAborted(pending, signal)).token;
    },
    invalidate(refused) {
      // Several requests can be refused with one token. Only the first drops
      // it: by the time the others say so, a new one may be here.
      if (refused !== undefined && current?.token !== refused) return;
      if (current) refusedLast = true;
      current = undefined;
    },
  };
}

function unlessAborted<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise;
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    if (signal.aborted) onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}
