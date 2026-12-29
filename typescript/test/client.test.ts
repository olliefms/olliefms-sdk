import { describe, expect, expectTypeOf, it, vi } from "vitest";
import {
  can,
  createClient,
  downloadName,
  featureOn,
  OllieApiError,
  OllieNetworkError,
  OllieTimeoutError,
  reach,
  SCOPE_PREFIX,
  type Schema,
  type TokenProvider,
} from "../src/index.js";
import { json, mockFetch, problem } from "./helpers.js";

const BASE = "https://fleet.example.com/";
const fastRetry = { baseDelayMs: 1, maxDelayMs: 5 };

describe("requests", () => {
  it("builds the URL, signs with the token, and parses JSON", async () => {
    const fetch = mockFetch(json({ items: [], nextCursor: null }));
    const client = createClient({ baseUrl: BASE, auth: "tok", fetch });
    const page = await client.loads.list({ status: ["open", "invoiced"], limit: 10 });
    expect(page).toEqual({ items: [], nextCursor: null });
    const [req] = fetch.seen;
    expect(req?.method).toBe("GET");
    expect(req?.url.toString()).toBe(
      "https://fleet.example.com/v1/loads?status=open&status=invoiced&limit=10",
    );
    expect(req?.headers.get("authorization")).toBe("Bearer tok");
    expect(req?.headers.get("idempotency-key")).toBeNull();
  });

  it("sends an empty list empty, not as no filter", async () => {
    const fetch = mockFetch(json({ items: [], nextCursor: null }));
    await createClient({ baseUrl: BASE, auth: "tok", fetch }).trips.list({ status: [] });
    expect(fetch.seen[0]?.url.search).toBe("?status=");
  });

  it("fills and encodes path parameters", async () => {
    const fetch = mockFetch(json({ id: "a/b" }));
    const client = createClient({ baseUrl: BASE, auth: "tok", fetch });
    await client.loads.updateStop("l 1", "s/2", { notes: "x" } as never);
    expect(fetch.seen[0]?.url.pathname).toBe("/v1/loads/l%201/stops/s%2F2");
    expect(fetch.seen[0]?.method).toBe("PATCH");
    expect(fetch.seen[0]?.headers.get("content-type")).toBe("application/json");
  });

  it("takes a client id that is a web address", async () => {
    const fetch = mockFetch(json({}));
    const client = createClient({ baseUrl: BASE, auth: "tok", fetch });
    await client.idp.clients.get("https://agent.example/a%20b/client.json?v=1");
    expect(fetch.seen[0]?.url.pathname).toBe(
      "/v1/idp/clients/https%3A%2F%2Fagent.example%2Fa%2520b%2Fclient.json%3Fv%3D1",
    );
    expect(fetch.seen[0]?.url.search).toBe("");
  });

  it("refuses what would quietly do something else", async () => {
    const fetch = mockFetch();
    const client = createClient({ baseUrl: BASE, auth: "tok", fetch });
    for (const id of ["", ".", ".."]) await expect(client.loads.get(id)).rejects.toThrow(TypeError);
    await expect(client.loads.list({}, { idempotencyKey: "k" })).rejects.toThrow(/takes no Idempotency-Key/);
    expect(fetch.seen).toEqual([]);
  });

  it("sends no credential on a public operation", async () => {
    const fetch = mockFetch(json({ token: "olldv_x", expiresAt: new Date().toISOString() }));
    const getToken = vi.fn(async () => "tok");
    const client = createClient({ baseUrl: BASE, auth: { getToken }, fetch });
    await client.devices.unlock("dev1", { secret: "s" });
    expect(fetch.seen[0]?.headers.get("authorization")).toBeNull();
    expect(getToken).not.toHaveBeenCalled();
  });

  it("returns undefined for 204 and the Response for files", async () => {
    const fetch = mockFetch(new Response(null, { status: 204 }), new Response("PDF", { status: 200 }));
    const client = createClient({ baseUrl: BASE, auth: "tok", fetch });
    expect(await client.loads.delete("l1")).toBeUndefined();
    const res = await client.documents.pageContent("d1", 1);
    expect(res).toBeInstanceOf(Response);
    expect(await res.text()).toBe("PDF");
  });

  it("walks every page with listAll", async () => {
    const fetch = mockFetch(
      json({ items: [{ id: "1" }, { id: "2" }], nextCursor: "c1" }),
      // Empty, but not the end: the server left out what the caller may not see.
      json({ items: [], nextCursor: "c2" }),
      json({ items: [{ id: "3" }], nextCursor: null }),
    );
    const client = createClient({ baseUrl: BASE, auth: "tok", fetch });
    const ids: string[] = [];
    for await (const load of client.loads.listAll({ status: ["open"] })) ids.push(load.id);
    expect(ids).toEqual(["1", "2", "3"]);
    expect(fetch.seen[1]?.url.searchParams.get("cursor")).toBe("c1");
    expect(fetch.seen[1]?.url.searchParams.get("status")).toBe("open");
    expect(fetch.seen[2]?.url.searchParams.get("cursor")).toBe("c2");
  });

  it("answers a page by its number, with the total", async () => {
    const fetch = mockFetch(json({ items: [{ id: "1" }], nextCursor: null, total: 101 }));
    const client = createClient({ baseUrl: BASE, auth: "tok", fetch });
    const page = await client.trucks.list({ limit: 50, offset: 100, total: "true" });
    expect(page.total).toBe(101);
    expect(fetch.seen[0]?.url.search).toBe("?limit=50&offset=100&total=true");
  });

  it("drops an offset once it has a cursor, and offers none to listAll", async () => {
    const fetch = mockFetch(
      json({ items: [{ id: "1" }], nextCursor: "c1" }),
      json({ items: [{ id: "2" }], nextCursor: null }),
    );
    const client = createClient({ baseUrl: BASE, auth: "tok", fetch });
    const from = client.transport.paginate("trucks.list", { query: { offset: 7, sort: "-unitNumber" } });
    for await (const _ of from);
    expect(fetch.seen.map((r) => r.url.search)).toEqual([
      "?offset=7&sort=-unitNumber",
      "?sort=-unitNumber&cursor=c1",
    ]);
    type Asked = NonNullable<Parameters<typeof client.trucks.listAll>[0]>;
    expectTypeOf<Asked>().toHaveProperty("terminalId");
    expectTypeOf<Asked>().not.toHaveProperty("offset");
    expectTypeOf<Asked>().not.toHaveProperty("total");
  });

  it("uploads a document as multipart", async () => {
    const fetch = mockFetch(json({ id: "d1" }, 201));
    const client = createClient({ baseUrl: BASE, auth: "tok", fetch });
    await client.documents.create({
      metadata: { type: "pod", links: [{ kind: "trip", id: "t1" }] },
      pages: [
        new Uint8Array([1, 2, 3]),
        { data: new Blob(["x"]), filename: "back.jpg", contentType: "image/jpeg" },
      ],
    });
    const form = fetch.seen[0]?.body as FormData;
    expect(form).toBeInstanceOf(FormData);
    expect(JSON.parse(form.get("metadata") as string)).toEqual({
      type: "pod",
      links: [{ kind: "trip", id: "t1" }],
    });
    const pages = form.getAll("page") as File[];
    expect(pages.map((p) => p.name)).toEqual(["page-1", "back.jpg"]);
    expect(fetch.seen[0]?.headers.get("idempotency-key")).toMatch(/^[0-9a-f-]{36}$/);
  });
});

describe("field errors", () => {
  it("says which fields a validation error is about", async () => {
    const errors = [{ path: "stops.0.facilityId", message: "Required" }, null];
    const fetch = mockFetch(json({ detail: "One or more fields are invalid", errors }, 400));
    const client = createClient({ baseUrl: BASE, auth: "tok", fetch });
    const err = await client.loads.list().catch((e: unknown) => e as OllieApiError);
    expect(err).toMatchObject({ fields: [errors[0]] });
    expect((err as OllieApiError).message).toContain("(stops.0.facilityId: Required)");
  });
});

describe("files", () => {
  it("sends a file as the body with its own type", async () => {
    const fetch = mockFetch(json({}));
    const client = createClient({ baseUrl: BASE, auth: "tok", fetch });
    await client.brand.logoSet({ data: new Uint8Array([1, 2]), contentType: "image/png" });
    expect(fetch.seen[0]?.method).toBe("PUT");
    expect(fetch.seen[0]?.headers.get("content-type")).toBe("image/png");
    expect(fetch.seen[0]?.body).toMatchObject({ size: 2 });
    await expect(client.brand.logoSet(new Blob(["x"]))).rejects.toThrow(/content type/);
  });

  it("reads a download's name", () => {
    const named = (h: string) => downloadName(new Response("", { headers: { "content-disposition": h } }));
    expect(named('attachment; filename="a \\"b\\".csv"')).toBe('a "b".csv');
    expect(named("inline; filename=\"x_.pdf\"; filename*=UTF-8''x%C3%A9.pdf")).toBe("xé.pdf");
    expect(downloadName(new Response(""))).toBeUndefined();
  });
});

describe("can and reach", () => {
  const me = { scopes: ["acme:loads:read:self", "acme:trips:read"], scopePrefix: "acme:" };
  it("judges operations by the scopes held", () => {
    expect(reach(me, "loads.list")).toBe("own");
    expect(reach(me, "trips.list")).toBe("all");
    expect(reach(me, "loads.create")).toBe("none");
    expect(can(me, "loads.list", "trips.list")).toBe(true);
    expect(can(me, "loads.list", "loads.create")).toBe(false);
    // Any signed-in caller, and a public operation.
    expect(can([], "me.get", "system.version")).toBe(true);
    expect(can([`${SCOPE_PREFIX}loads:write`], "loads.create")).toBe(true);
  });

  it("knows what a company switched off", () => {
    const scopes = ["loads:read", "loads:invoice", "loads:write"];
    const off = { scopes, features: ["ifta"] };
    expect(featureOn(off, "invoices.list")).toBe(false);
    expect(featureOn(off, "loads.create")).toBe(true);
    // It can be read and taken back, not added to.
    expect(can(off, "invoices.list", "invoices.void", "loads.create")).toBe(true);
    expect(reach(off, "invoices.create")).toBe("none");
    expect(can({ scopes, features: ["invoicing"] }, "invoices.create")).toBe(true);
    // Not known: all on.
    expect(can({ scopes }, "invoices.create") && can(scopes, "invoices.create")).toBe(true);
    expect(featureOn(scopes, "invoices.create")).toBe(true);
  });
});

describe("idempotency and retries", () => {
  it("sends one key per write and reuses it on retries", async () => {
    const fetch = mockFetch(problem(503, "unavailable"), json({ id: "l1" }, 201));
    const client = createClient({ baseUrl: BASE, auth: "tok", fetch, retry: fastRetry });
    await client.loads.create({} as Schema<"LoadCreate">);
    const keys = fetch.seen.map((r) => r.headers.get("idempotency-key"));
    expect(keys[0]).toMatch(/^[0-9a-f-]{36}$/);
    expect(keys[1]).toBe(keys[0]);
  });

  it("uses the caller's key", async () => {
    const fetch = mockFetch(json({ id: "l1" }, 201));
    const client = createClient({ baseUrl: BASE, auth: "tok", fetch });
    await client.loads.create({} as Schema<"LoadCreate">, { idempotencyKey: "mine" });
    expect(fetch.seen[0]?.headers.get("idempotency-key")).toBe("mine");
  });

  it("does not retry a write that takes no key", async () => {
    const fetch = mockFetch(problem(503, "unavailable"));
    const client = createClient({ baseUrl: BASE, auth: "tok", fetch, retry: fastRetry });
    await expect(client.documents.archive("d1")).rejects.toMatchObject({ status: 503 });
    expect(fetch.seen).toHaveLength(1);
  });

  it("retries a replay-safe write without a key", async () => {
    const fetch = mockFetch(new TypeError("reset"), json({ accepted: 1, duplicates: 0 }));
    const client = createClient({ baseUrl: BASE, auth: "tok", fetch, retry: fastRetry });
    await client.positions.send({ points: [] } as never);
    expect(fetch.seen).toHaveLength(2);
  });

  it("honours Retry-After on 429", async () => {
    const fetch = mockFetch(json({}, 429, { "retry-after": "0" }), json({ items: [], nextCursor: null }));
    const client = createClient({ baseUrl: BASE, auth: "tok", fetch, retry: fastRetry });
    await client.trips.list();
    expect(fetch.seen).toHaveLength(2);
  });

  it("does not retry sooner than a long Retry-After asks", async () => {
    const fetch = mockFetch(json({}, 429, { "retry-after": "60" }));
    const client = createClient({ baseUrl: BASE, auth: "tok", fetch, retry: fastRetry });
    await expect(client.trips.list()).rejects.toMatchObject({ status: 429, retryAfterMs: 60_000 });
    expect(fetch.seen).toHaveLength(1);
  });

  it("retries when an answer is cut off half way", async () => {
    const cut = new Response(
      new ReadableStream({
        start(c) {
          c.enqueue(new TextEncoder().encode('{"items":['));
          c.error(new TypeError("reset"));
        },
      }),
    );
    const fetch = mockFetch(cut, json({ items: [], nextCursor: null }));
    const client = createClient({ baseUrl: BASE, auth: "tok", fetch, retry: fastRetry });
    expect(await client.trips.list()).toEqual({ items: [], nextCursor: null });
  });

  it("tries again when the token could not be fetched, even for a write without a key", async () => {
    let n = 0;
    const auth: TokenProvider = {
      getToken: async () => {
        if (++n === 1) throw new OllieNetworkError("signing in", { cause: new Error("down") });
        return "tok";
      },
    };
    const fetch = mockFetch(new Response(null, { status: 204 }));
    const client = createClient({ baseUrl: BASE, auth, fetch, retry: fastRetry });
    await client.documents.archive("d1");
    expect(fetch.seen).toHaveLength(1);
  });

  it("waits out a key that is still in progress, but not other conflicts", async () => {
    const fetch = mockFetch(problem(409, "idempotency-in-progress"), json({ id: "t1" }));
    const client = createClient({ baseUrl: BASE, auth: "tok", fetch, retry: fastRetry });
    await client.trips.dispatch("t1");
    expect(fetch.seen).toHaveLength(2);

    const fetch2 = mockFetch(problem(409, "invalid-transition"));
    const client2 = createClient({ baseUrl: BASE, auth: "tok", fetch: fetch2, retry: fastRetry });
    await expect(client2.trips.dispatch("t1")).rejects.toMatchObject({ code: "invalid-transition" });
    expect(fetch2.seen).toHaveLength(1);
  });

  it("gives up after maxAttempts with the last error", async () => {
    const fetch = mockFetch(new TypeError("a"), new TypeError("b"), new TypeError("c"));
    const client = createClient({ baseUrl: BASE, auth: "tok", fetch, retry: fastRetry });
    await expect(client.trips.list()).rejects.toBeInstanceOf(OllieNetworkError);
    expect(fetch.seen).toHaveLength(3);
  });

  it("can be turned off", async () => {
    const fetch = mockFetch(problem(503, "unavailable"));
    const client = createClient({ baseUrl: BASE, auth: "tok", fetch, retry: false });
    await expect(client.trips.list()).rejects.toBeInstanceOf(OllieApiError);
    expect(fetch.seen).toHaveLength(1);
  });

  it("times out", async () => {
    const fetch = mockFetch(
      (req) =>
        new Promise<Response>((_, reject) => {
          req.signal?.addEventListener("abort", () => reject(req.signal?.reason));
        }),
    );
    const client = createClient({ baseUrl: BASE, auth: "tok", fetch, retry: false, timeoutMs: 10 });
    await expect(client.trips.list()).rejects.toBeInstanceOf(OllieTimeoutError);
  });
});

describe("auth and errors", () => {
  it("refreshes the token once on 401", async () => {
    let n = 0;
    const provider: TokenProvider = { getToken: async () => `tok${++n}`, invalidate: vi.fn() };
    const fetch = mockFetch(problem(401, "invalid_token"), json({ id: "me" }));
    const client = createClient({ baseUrl: BASE, auth: provider, fetch });
    await client.me.get();
    expect(provider.invalidate).toHaveBeenCalledOnce();
    expect(fetch.seen.map((r) => r.headers.get("authorization"))).toEqual(["Bearer tok1", "Bearer tok2"]);
  });

  it("maps a problem document to OllieApiError", async () => {
    const fetch = mockFetch(problem(403, "insufficient_scope", "Needs loads:write"));
    const client = createClient({ baseUrl: BASE, auth: "tok", fetch });
    const err = await client.loads.update("l1", {}).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OllieApiError);
    expect(err).toMatchObject({
      status: 403,
      code: "insufficient_scope",
      detail: "Needs loads:write",
      operationId: "loads.update",
    });
  });
});

describe("types", () => {
  it("derives parameters and results from the spec", () => {
    const client = createClient({ baseUrl: BASE });
    expectTypeOf(client.loads.get).parameter(0).toEqualTypeOf<string | number>();
    expectTypeOf(client.loads.get).returns.resolves.toEqualTypeOf<Schema<"Load">>();
    expectTypeOf(client.loads.delete).returns.resolves.toEqualTypeOf<undefined>();
    expectTypeOf(client.documents.pageContent).returns.resolves.toEqualTypeOf<Response>();
    expectTypeOf(client.loads.listAll).returns.toEqualTypeOf<AsyncIterable<Schema<"Load">>>();
  });
});
