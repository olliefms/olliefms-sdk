import { describe, expect, expectTypeOf, it, vi } from "vitest";
import {
  createClient,
  OllieApiError,
  type Schema,
  type StreamEvent,
  type TokenProvider,
} from "../src/index.js";
import { SseParser } from "../src/streams.js";
import { mockFetch, problem } from "./helpers.js";

const BASE = "https://fleet.example.com";
const quick = { reconnectDelayMs: 1, maxReconnectDelayMs: 2 };

/** An SSE answer that sends the chunks, then ends, breaks, or stays open. */
function sse(chunks: string[], then: "end" | "error" | "open" = "end") {
  return (req: { signal: AbortSignal | null | undefined }) =>
    new Response(
      new ReadableStream({
        start(c) {
          req.signal?.addEventListener("abort", () => {
            try {
              c.error(req.signal?.reason);
            } catch {}
          });
          for (const chunk of chunks) c.enqueue(new TextEncoder().encode(chunk));
          if (then === "end") c.close();
          if (then === "error") setTimeout(() => c.error(new TypeError("reset")), 1);
        },
      }),
      { headers: { "content-type": "text/event-stream" } },
    );
}

const event = (id: number, type = "load.updated") =>
  `id: ${id}\nevent: ${type}\ndata: {"entityKind":"load","entityId":"l${id}","payload":{}}\n\n`;

describe("SseParser", () => {
  it("reads fields, comments, several data lines and every line ending, however it is cut", () => {
    const text = "\uFEFF: hi\r\nid: 7\r\nevent: a\r\ndata: one\r\ndata:two\r\n\r\nid: 8\r\rdata\n\n: x\n\n";
    const want = [{ id: "7", event: "a", data: "one\ntwo" }, { id: "8" }, { data: "" }];
    for (let size = 1; size <= text.length; size++) {
      const parser = new SseParser();
      const got = [];
      for (let i = 0; i < text.length; i += size) got.push(...parser.push(text.slice(i, i + size)));
      expect(got).toEqual(want);
    }
  });
});

describe("streams", () => {
  it("yields typed events, and resumes after the last id when the server ends it", async () => {
    const fetch = mockFetch(
      sse(["id: 4\n\n", event(5)]),
      sse([event(6), event(7)], "error"),
      sse([event(8)], "open"),
    );
    const client = createClient({ baseUrl: BASE, auth: "tok", fetch });
    const got: StreamEvent[] = [];
    for await (const e of client.events.stream({ entityKind: "load" }, quick)) {
      got.push(e);
      if (e.id === 8) break;
    }
    expect(got.map((e) => [e.id, e.type, e.entityId])).toEqual([
      [5, "load.updated", "l5"],
      [6, "load.updated", "l6"],
      [7, "load.updated", "l7"],
      [8, "load.updated", "l8"],
    ]);
    expect(fetch.seen.map((r) => r.headers.get("last-event-id"))).toEqual([null, "5", "7"]);
    expect(fetch.seen[0]?.url.search).toBe("?entityKind=load");
    expect(fetch.seen[0]?.headers.get("accept")).toBe("text/event-stream");
    // Leaving the loop closes the connection.
    expect(fetch.seen[2]?.signal?.aborted).toBe(true);
  });

  it("resumes from the start id when the stream ends before its first item", async () => {
    const fetch = mockFetch(
      sse(["id: 41\n\n"]),
      sse(['id: 42\nevent: notification\ndata: {"id":42,"type":"load.assigned"}\n\n'], "open"),
    );
    const client = createClient({ baseUrl: BASE, auth: "tok", fetch });
    for await (const n of client.notifications.stream(quick)) {
      expectTypeOf(n).toEqualTypeOf<Schema<"Notification">>();
      expect(n).toEqual({ id: 42, type: "load.assigned" });
      break;
    }
    expect(fetch.seen[1]?.headers.get("last-event-id")).toBe("41");
  });

  it("waits before reopening a tablet's change stream that ended early, though it sent its versions", async () => {
    const all = { trip: "a", tips: null, choices: "b", crew: "c", equipment: "d", brand: "e" };
    const opening = `id: 0\n\nid: 1782000000000\nevent: versions\ndata: ${JSON.stringify(all)}\n\n`;
    const fetch = mockFetch(sse([opening]), sse([opening]), sse([opening], "open"));
    const client = createClient({ baseUrl: BASE, auth: "tok", fetch });
    const stop = new AbortController();
    const waits: number[] = [];
    let since = 0;
    const onStatus = (s: string) => {
      if (s === "waiting") since = Date.now();
      if (s === "connecting" && since) waits.push(Date.now() - since);
    };
    let n = 0;
    const options = { reconnectDelayMs: 60, signal: stop.signal, onStatus };
    for await (const versions of client.me.changesStream(options)) {
      expectTypeOf(versions).toEqualTypeOf<Schema<"TabletVersions">>();
      expect(versions).toEqual(all);
      if (++n === 3) break;
    }
    // At once the first time, then at least half of twice the delay.
    expect(waits).toHaveLength(2);
    expect(waits[1]).toBeGreaterThanOrEqual(55);
    expect(waits[0]).toBeLessThan(waits[1] as number);
  });

  it.each([
    { name: "waits before reopening a stream that ended early, though items came", step: 1, atOnce: false },
    // The caller may not see the last rows of the page.
    { name: "reopens at once after a page of a replay", step: 430, atOnce: true },
  ])("$name", async ({ step, atOnce }) => {
    const fetch = mockFetch(
      sse(["id: 1\n\n", event(1 + step)]),
      sse([event(1 + 2 * step)]),
      sse([event(1 + 3 * step)]),
      sse([event(1 + 4 * step)], "open"),
    );
    const client = createClient({ baseUrl: BASE, auth: "tok", fetch });
    const waits: number[] = [];
    let since = 0;
    const onStatus = (s: string) => {
      if (s === "waiting") since = Date.now();
      if (s === "connecting" && since) waits.push(Date.now() - since);
    };
    const ids: number[] = [];
    for await (const e of client.events.stream({}, { reconnectDelayMs: 100, onStatus })) {
      if (ids.push(e.id) === 4) break;
    }
    expect(ids).toEqual([1, 2, 3, 4].map((n) => 1 + n * step));
    // The first is at once either way; the last at least half of four times the delay.
    if (atOnce) expect(Math.max(...waits.slice(1))).toBeLessThan(90);
    else expect(waits[2]).toBeGreaterThanOrEqual(190);
  });

  it("gets a new token after a 401, and throws at the second", async () => {
    let n = 0;
    const invalidate = vi.fn();
    const auth: TokenProvider = { getToken: async () => `t${++n}`, invalidate };
    const fetch = mockFetch(problem(401, "invalid_token"), problem(401, "invalid_token"));
    const client = createClient({ baseUrl: BASE, auth, fetch });
    await expect(client.events.stream({}, quick).next()).rejects.toMatchObject({ status: 401 });
    expect(invalidate.mock.calls).toEqual([["t1"], ["t2"]]);
  });

  it("throws what reconnecting cannot change, and outlasts what it can", async () => {
    const statuses: string[] = [];
    const fetch = mockFetch(
      new TypeError("offline"),
      problem(503, "unavailable"),
      problem(429, "too-many-streams"),
      problem(403, "insufficient_scope"),
    );
    const client = createClient({ baseUrl: BASE, auth: "tok", fetch });
    const stream = client.events.stream({}, { ...quick, onStatus: (s) => statuses.push(s) });
    await expect(stream.next()).rejects.toBeInstanceOf(OllieApiError);
    expect(fetch.seen).toHaveLength(4);
    expect(statuses.slice(0, 3)).toEqual(["connecting", "waiting", "connecting"]);
  });

  it("reconnects when nothing arrives, not even a heartbeat", async () => {
    const fetch = mockFetch(sse([event(1)], "open"), sse([event(2)], "open"));
    const client = createClient({ baseUrl: BASE, auth: "tok", fetch });
    const ids: number[] = [];
    for await (const e of client.events.stream({}, { ...quick, idleTimeoutMs: 20 })) {
      ids.push(e.id);
      if (e.id === 1) await new Promise((r) => setTimeout(r, 40)); // A slow caller is not an idle server.
      if (e.id === 2) break;
    }
    expect(ids).toEqual([1, 2]);
  });

  it("ends quietly when aborted, while waiting or reading", async () => {
    const stop = new AbortController();
    const fetch = mockFetch(sse([event(1)], "open"));
    const client = createClient({ baseUrl: BASE, auth: "tok", fetch });
    const ids: number[] = [];
    for await (const e of client.events.stream({}, { signal: stop.signal })) {
      ids.push(e.id);
      setTimeout(() => stop.abort(), 5);
    }
    expect(ids).toEqual([1]);
    expect((await client.events.stream({}, { signal: stop.signal }).next()).done).toBe(true);
  });
});
