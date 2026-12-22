import { OllieNetworkError } from "../errors.js";
import { attemptSignal } from "../util.js";

/** How long a token, unlock or discovery request may take. */
const AUTH_TIMEOUT_MS = 30_000;

/**
 * The given fetch, or the global one, for requests that get a credential: with
 * a time limit, and a failure to reach the server thrown as OllieNetworkError.
 */
export function authFetch(given: typeof fetch | undefined): typeof fetch {
  return async (url, init) => {
    const limit = attemptSignal(AUTH_TIMEOUT_MS);
    try {
      return await (given ?? globalThis.fetch)(url, { ...init, signal: limit.signal });
    } catch (cause) {
      throw new OllieNetworkError("signing in", { cause });
    } finally {
      limit.clear();
    }
  };
}
