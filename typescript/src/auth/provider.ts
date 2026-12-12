/**
 * Where the client gets its bearer token. The client asks before each request,
 * and calls `invalidate` once when the server answers 401, then asks again
 * and retries that request once.
 */
export interface TokenProvider {
  getToken(signal?: AbortSignal): Promise<string>;
  invalidate?(): void;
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
 * `invalidate`.
 */
export function cachedToken(
  fetchToken: (signal?: AbortSignal) => Promise<ExpiringToken>,
  now: () => number = Date.now,
): TokenProvider {
  let current: ExpiringToken | undefined;
  let pending: Promise<ExpiringToken> | undefined;
  return {
    async getToken(signal) {
      if (current && current.expiresAt - EXPIRY_SKEW_MS > now()) return current.token;
      if (!pending) {
        pending = fetchToken(signal).finally(() => {
          pending = undefined;
        });
      }
      current = await pending;
      return current.token;
    },
    invalidate() {
      current = undefined;
    },
  };
}
