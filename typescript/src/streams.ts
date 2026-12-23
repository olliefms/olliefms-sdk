import { OllieApiError, OllieAuthError, OllieError } from "./errors.js";
import type { OperationId } from "./generated/operations.js";
import type { components } from "./generated/schema.js";
import { sleep } from "./util.js";

type EventRecord = components["schemas"]["Event"];

/** One event from `client.events.stream()`: an Event without the fields only the list gives. */
export type StreamEvent = Omit<EventRecord, "actorId" | "onBehalfOfUserId" | "severity">;

/** What each stream yields. */
export type StreamItem<K extends OperationId> = K extends "events.stream"
  ? StreamEvent
  : K extends "notifications.stream"
    ? components["schemas"]["Notification"]
    : K extends "me.changesStream"
      ? components["schemas"]["TabletVersions"]
      : never;

export type StreamStatus = "connecting" | "open" | "waiting";

export interface StreamOptions {
  /** Ends the stream. The iterator finishes; it does not throw. */
  signal?: AbortSignal;
  /**
   * Resume after this id: the `id` of the last item you handled. Without it
   * the stream starts from now.
   */
  lastEventId?: number;
  /** Told when the stream connects, opens, and waits to reconnect, for a "live" indicator. */
  onStatus?: (status: StreamStatus, error?: unknown) => void;
  /** First wait before reconnecting after a failure, in milliseconds, doubled each time. Default 1000. */
  reconnectDelayMs?: number;
  /** Longest wait before reconnecting. Default 30000. */
  maxReconnectDelayMs?: number;
  /**
   * Reconnect when nothing, not even a heartbeat, has arrived for this long.
   * The server sends one every 25 seconds. Default 60000.
   */
  idleTimeoutMs?: number;
  /** Extra headers. */
  headers?: Record<string, string>;
}

/** One server-sent event frame. A frame may carry only an id. */
export interface SseFrame {
  id?: string;
  event?: string;
  data?: string;
}

/** Splits a stream of text chunks into frames, by the rules of the HTML standard. */
export class SseParser {
  private buffer = "";
  private frame: SseFrame = {};
  private data: string[] = [];
  private started = false;

  push(chunk: string): SseFrame[] {
    this.buffer += chunk;
    if (!this.started && this.buffer) {
      this.started = true;
      if (this.buffer.startsWith("\uFEFF")) this.buffer = this.buffer.slice(1);
    }
    const frames: SseFrame[] = [];
    for (;;) {
      const at = this.buffer.search(/[\r\n]/);
      if (at < 0) return frames;
      // A CR at the very end may be the first half of a CRLF still to come.
      if (this.buffer[at] === "\r" && at === this.buffer.length - 1) return frames;
      const line = this.buffer.slice(0, at);
      this.buffer = this.buffer.slice(at + (this.buffer.startsWith("\r\n", at) ? 2 : 1));
      if (line) this.field(line);
      else {
        if (this.data.length) this.frame.data = this.data.join("\n");
        if (Object.keys(this.frame).length) frames.push(this.frame);
        this.frame = {};
        this.data = [];
      }
    }
  }

  private field(line: string) {
    const colon = line.indexOf(":");
    if (colon === 0) return; // A comment: the heartbeat.
    const name = colon < 0 ? line : line.slice(0, colon);
    const value = colon < 0 ? "" : line.slice(colon + 1).replace(/^ /, "");
    if (name === "data") this.data.push(value);
    else if (name === "id" && !value.includes("\0")) this.frame.id = value;
    else if (name === "event") this.frame.event = value;
  }
}

function itemOf(id: number, frame: SseFrame, op: string): unknown {
  const data = JSON.parse(frame.data as string) as object;
  // A notification's data is the whole record. An event's leaves its id and
  // type to the frame.
  return op === "events.stream" ? { id, type: frame.event, ...data } : data;
}

// Any answer that more of the same request cannot change: a lost scope, a bad
// filter. A refused token gets one more try with a new one.
const mayPass = (status = 500) => status >= 500 || status === 429 || status === 408;
// Sends its whole state each time it opens, and its ids are times: neither an
// item nor an id says how the connection did.
const SENDS_ALL = new Set(["me.changesStream"]);
// The server ends a replay after a page of 500 rows, and the ids move that far. A
// server before olliefms-server's next release says only the last id the caller
// may see, which can fall short; live events seldom come this fast.
const REPLAY_PAGE = 100;
const isFinal = (err: unknown) =>
  (err instanceof OllieApiError || err instanceof OllieAuthError) &&
  ((err instanceof OllieAuthError && err.signedOut) || !mayPass(err.status));

/**
 * Opens a stream, yields its items, and opens it again after the last id it
 * saw whenever it ends: the server ends one at the credential's expiry, after a
 * long replay, and when it restarts. Nothing is missed or repeated. Throws only
 * for an answer that reconnecting cannot change.
 */
export async function* streamEvents<T>(
  op: string,
  options: StreamOptions,
  open: (lastEventId: number | undefined, signal: AbortSignal) => Promise<Response>,
): AsyncGenerator<T, void, undefined> {
  const { signal, onStatus } = options;
  const firstDelay = options.reconnectDelayMs ?? 1000;
  const maxDelay = options.maxReconnectDelayMs ?? 30_000;
  const idleMs = options.idleTimeoutMs ?? 60_000;
  let lastId = options.lastEventId;
  let failures = 0;
  let refused = false;

  while (!signal?.aborted) {
    const connection = new AbortController();
    const stop = () => connection.abort(signal?.reason);
    signal?.addEventListener("abort", stop, { once: true });
    // Runs only while waiting for the server, never while the caller handles an item.
    const waiting = async <R>(step: Promise<R>): Promise<R> => {
      const timer = setTimeout(
        () => connection.abort(new OllieError(`${op}: nothing received for ${idleMs} ms`)),
        idleMs,
      );
      try {
        return await step;
      } finally {
        clearTimeout(timer);
      }
    };
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    let failure: unknown;
    const startId = lastId;
    const startedAt = Date.now();
    let received = false;
    try {
      onStatus?.("connecting");
      const res = await waiting(open(lastId, connection.signal));
      if (!res.body)
        throw new TypeError(
          `${op}: this fetch cannot stream a response body (React Native's cannot: pass one that can)`,
        );
      reader = res.body.getReader();
      onStatus?.("open");
      const parser = new SseParser();
      const decoder = new TextDecoder();
      for (;;) {
        const { done, value } = await waiting(reader.read());
        if (done) break;
        refused = false;
        for (const frame of parser.push(decoder.decode(value, { stream: true }))) {
          const id = frame.id !== undefined && /^\d+$/.test(frame.id) ? Number(frame.id) : undefined;
          if (frame.data !== undefined && id !== undefined) {
            const item = itemOf(id, frame, op) as T;
            // Moved on before the item is handed over: a caller that throws or
            // breaks here is done with this iterator either way.
            lastId = id;
            received = true;
            yield item;
            if (signal?.aborted) return;
          } else if (id !== undefined) {
            lastId = id;
          }
        }
      }
    } catch (err) {
      if (signal?.aborted) return;
      if (err instanceof TypeError && !reader && /cannot stream/.test(err.message)) throw err;
      if (err instanceof OllieApiError && err.status === 401 && !refused) refused = true;
      else if (isFinal(err)) throw err;
      failure = err;
    } finally {
      signal?.removeEventListener("abort", stop);
      connection.abort();
      await reader?.cancel().catch(() => {});
    }
    // A connection that got somewhere, or held for a while, starts the count
    // again; ended by the server, it is reopened at once. The id a new stream
    // starts from is not progress. Nor is an item before an early end, unless a
    // page of a replay went by: past its limit the server ends the caller's
    // oldest stream, and busy ones that reopened at once would go on ending each
    // other. Otherwise wait, longer each time, and never all clients at once.
    const moved = startId !== undefined && lastId !== undefined ? lastId - startId : 0;
    const progress = failure ? received || moved > 0 : moved >= REPLAY_PAGE;
    if ((progress && !SENDS_ALL.has(op)) || Date.now() - startedAt >= 10_000) failures = 0;
    const backoff = Math.min(maxDelay, firstDelay * 2 ** Math.min(failures, 20));
    const asked = failure instanceof OllieApiError ? failure.retryAfterMs : undefined;
    const delay = Math.max(
      asked ?? 0,
      failures === 0 && !failure ? 0 : backoff / 2 + (Math.random() * backoff) / 2,
    );
    failures++;
    onStatus?.("waiting", failure);
    try {
      await sleep(delay, signal);
    } catch {
      return;
    }
  }
}
