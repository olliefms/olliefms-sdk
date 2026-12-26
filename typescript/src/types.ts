import type { OPERATIONS, OperationId } from "./generated/operations.js";
import type { operations } from "./generated/schema.js";
import type { StreamItem, StreamOptions } from "./streams.js";
import type { DocumentUpload, FileBody } from "./upload.js";

export type { components } from "./generated/schema.js";
export type { OperationId };

/** A server schema by name, such as `Schema<"Load">`. */
export type Schema<N extends keyof import("./generated/schema.js").components["schemas"]> =
  import("./generated/schema.js").components["schemas"][N];

type Op<K extends OperationId> = K extends keyof operations ? operations[K] : never;

/** The query parameters of an operation. */
export type Query<K extends OperationId> =
  Op<K> extends { parameters: { query?: infer Q } } ? NonNullable<Q> : never;

/** The query parameters of a list read to its end: the SDK sees to the place in it, and counts nothing. */
export type PageQuery<K extends OperationId> = Omit<Query<K>, "cursor" | "offset" | "total">;

/** The JSON request body of an operation. */
export type Body<K extends OperationId> =
  Op<K> extends {
    requestBody?: { content: { "application/json": infer B } };
  }
    ? B
    : never;

type JsonOf<R> = R extends { content: { "application/json": infer J } } ? J : never;
type Success<K extends OperationId> =
  Op<K> extends { responses: infer R }
    ? R extends Record<number | string, unknown>
      ? { [C in keyof R]: C extends 200 | 201 | 202 | "200" | "201" | "202" ? JsonOf<R[C]> : never }[keyof R]
      : never
    : never;

/** What an operation resolves to: parsed JSON, nothing for 204, or the raw Response for files. */
export type Result<K extends OperationId> = (typeof OPERATIONS)[K]["response"] extends "binary"
  ? Response
  : (typeof OPERATIONS)[K]["response"] extends "empty"
    ? undefined
    : Success<K>;

/** One item of a list operation's page. */
export type Item<K extends OperationId> = Success<K> extends { items: (infer I)[] } ? I : never;

export type PathParam = string | number;

export interface RequestOptions {
  /** Cancels the request, any retries still to come, and a file still being read. Use one per download. */
  signal?: AbortSignal;
  /** Overrides the client's timeout for this call, in milliseconds. */
  timeoutMs?: number;
  /**
   * The Idempotency-Key to send. By default the SDK makes one per call and
   * reuses it on its own retries; pass your own to retry safely across app
   * restarts.
   */
  idempotencyKey?: string;
  /** Extra headers for this call. */
  headers?: Record<string, string>;
  /** Overrides the client's retry policy for this call; false disables retries. */
  retry?: Partial<RetryPolicy> | false;
}

export interface RetryPolicy {
  /** Attempts in all, including the first. Default 3. */
  maxAttempts: number;
  /** First backoff delay in milliseconds, doubled each attempt, with jitter. Default 300. */
  baseDelayMs: number;
  /** Longest wait between attempts. A Retry-After longer than this ends the retries. Default 10000. */
  maxDelayMs: number;
}

export interface CallInput {
  path?: Record<string, PathParam>;
  query?: object | undefined;
  body?: unknown;
  multipart?: DocumentUpload;
  file?: FileBody;
}

/** What the generated methods call. Implemented by the client. */
export interface Transport {
  call<K extends OperationId>(id: K, input: CallInput, options?: RequestOptions): Promise<Result<K>>;
  paginate<K extends OperationId>(id: K, input: CallInput, options?: RequestOptions): AsyncIterable<Item<K>>;
  stream<K extends OperationId>(
    id: K,
    input: CallInput,
    options?: StreamOptions,
  ): AsyncIterableIterator<StreamItem<K>>;
}
