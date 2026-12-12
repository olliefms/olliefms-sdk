export interface Seen {
  url: URL;
  method: string;
  headers: Headers;
  body: BodyInit | null | undefined;
  signal: AbortSignal | null | undefined;
}

type Reply = Response | ((req: Seen) => Response | Promise<Response>) | Error;

/** A fetch that answers from a queue of replies and records each request. */
export function mockFetch(...replies: Reply[]) {
  const seen: Seen[] = [];
  const fn = async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const req: Seen = {
      url: new URL(input instanceof Request ? input.url : String(input)),
      method: init.method ?? "GET",
      headers: new Headers(init.headers),
      body: init.body,
      signal: init.signal,
    };
    seen.push(req);
    const reply = replies.shift();
    if (!reply) throw new Error(`Unexpected request ${req.method} ${req.url}`);
    if (reply instanceof Error) throw reply;
    if (typeof reply === "function") return reply(req);
    return reply;
  };
  return Object.assign(fn as typeof fetch, { seen });
}

export const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

export const problem = (status: number, slug: string, detail?: string) =>
  new Response(
    JSON.stringify({ type: `https://olliefms.org/problems/${slug}`, title: slug, status, detail }),
    { status, headers: { "content-type": "application/problem+json" } },
  );
