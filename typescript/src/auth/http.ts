import { OllieAuthError, OllieNetworkError } from "../errors.js";
import { attemptSignal } from "../util.js";

/** How long a token, unlock or discovery request may take. */
const AUTH_TIMEOUT_MS = 30_000;

/**
 * The given fetch, or the global one, for requests that get a credential: with
 * a time limit on the whole answer, and a failure to reach the server thrown as
 * OllieNetworkError. A redirected POST is refused, since following it would
 * send the secret in its body to wherever it points. (React Native's fetch may
 * follow it all the same: it has no way to say no.)
 */
export function authFetch(given: typeof fetch | undefined, timeoutMs = AUTH_TIMEOUT_MS): typeof fetch {
  return async (url, init) => {
    const limit = attemptSignal(timeoutMs);
    const posting = init?.method === "POST";
    let res: Response;
    let text: string;
    try {
      res = await (given ?? globalThis.fetch)(url, {
        ...init,
        ...(posting ? { redirect: "manual" as const } : {}),
        signal: limit.signal,
      });
      // Read here, inside the limit: everything else waits on this answer.
      text = await res.text();
    } catch (cause) {
      throw new OllieNetworkError("signing in", { cause });
    } finally {
      limit.clear();
    }
    // A browser shows a redirect it did not follow as status 0.
    if (posting && (res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400)))
      throw new OllieAuthError(`${url} answered with a redirect, which is not followed`, res.status);
    return new Response(text || null, { status: res.status, headers: res.headers });
  };
}
