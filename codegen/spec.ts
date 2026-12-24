// Reads the vendored server spec into the operation table every language's
// generator works from. Nothing here is language-specific.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const ROOT = fileURLToPath(new URL("..", import.meta.url));
export const SPEC_PATH = `${ROOT}spec/openapi.json`;

const METHODS = ["get", "post", "put", "patch", "delete"] as const;
type Method = (typeof METHODS)[number];

// Writes without an Idempotency-Key that the server documents as replay-safe in
// prose only: positions are deduped by sender and recordedAt, an unlock only issues a fresh bearer, marking read or setting
// a notification channel twice changes nothing, a health report replaces the last,
// confirming a trip change again changes nothing, and a v2 export announced again, or a part of one sent again,
// goes on from where it was. An agent link kept again is the same link, and ending one twice ends it once.
const RETRY_SAFE = new Set([
  "agentLinks.end",
  "agentLinks.keep",
  "positions.send",
  "devices.unlock",
  "me.confirmTrip",
  "me.reportHealth",
  "notifications.markRead",
  "notifications.markAllRead",
  "notifications.updateSettings",
  "v2Import.sendPart",
  "v2Import.start",
]);

export type BodyKind = "none" | "json" | "multipart" | "binary";
export type ResponseKind = "json" | "empty" | "binary" | "sse";

export interface Operation {
  id: string;
  method: Uppercase<Method>;
  path: string;
  tag: string;
  summary: string;
  pathParams: string[];
  queryParams: { name: string; required: boolean }[];
  body: BodyKind;
  bodyRequired: boolean;
  response: ResponseKind;
  // Accepts Idempotency-Key: the SDK sends one on every call.
  idempotent: boolean;
  // Safe to send again without an Idempotency-Key.
  retrySafe: boolean;
  // Needs no credential.
  public: boolean;
  // Any one of these (with the spec's scope prefix) lets the caller in. Empty:
  // any signed-in caller. Null: public.
  scopes: string[] | null;
  // The feature it belongs to, which a company can switch off. Null: always on.
  feature: string | null;
  // A write that is taken while that feature is off, a few of them only in part.
  takenWhileOff: boolean;
  // A list with cursor paging: { items, nextCursor }.
  paginated: boolean;
}

interface RawParam {
  in: string;
  name: string;
  required?: boolean;
}
interface RawOp {
  operationId: string;
  tags?: string[];
  summary?: string;
  description?: string;
  parameters?: RawParam[];
  requestBody?: { required?: boolean; content?: Record<string, unknown> };
  responses: Record<string, { content?: Record<string, { schema?: unknown }> }>;
  "x-required-scopes"?: string[];
  "x-idempotent"?: boolean;
  "x-feature"?: string;
  "x-taken-while-off"?: boolean;
}

export interface Spec {
  openapi: string;
  info: { version: string };
  "x-scope-prefix"?: string;
  components?: { schemas?: Record<string, unknown> };
  paths: Record<string, Partial<Record<Method, RawOp>>>;
}

type Part = { $ref?: string; type?: string | string[]; description?: string; properties?: unknown };

/**
 * The server's library writes a named schema or null as allOf [the schema, {type: [object, null]}]
 * unless it is told otherwise. Read strictly that is never null, so it becomes the union that was meant.
 */
function fixNullable(_key: string, value: unknown): unknown {
  const parts = (value as { allOf?: Part[] } | null)?.allOf;
  if (!Array.isArray(parts) || parts.length !== 2) return value;
  const ref = parts.find((p) => p.$ref);
  const other = parts.find((p) => !p.$ref);
  if (!ref || !other || !Array.isArray(other.type) || !other.type.includes("null") || other.properties)
    return value;
  const { allOf: _, ...rest } = value as { allOf: Part[] };
  const description = other.description === undefined ? {} : { description: other.description };
  return { ...description, ...rest, anyOf: [ref, { type: "null" }] };
}

export function loadSpec(): Spec {
  return JSON.parse(readFileSync(SPEC_PATH, "utf8"), fixNullable) as Spec;
}

function successResponses(op: RawOp) {
  return Object.entries(op.responses).filter(([code]) => code.startsWith("2"));
}

function responseKind(op: RawOp): ResponseKind {
  const ok = successResponses(op);
  const types = ok.flatMap(([, r]) => Object.keys(r.content ?? {}));
  if (types.includes("text/event-stream")) return "sse";
  if (types.includes("application/json")) return "json";
  if (ok.every(([code]) => code === "204")) return "empty";
  return "binary";
}

function isPaginated(spec: Spec, op: RawOp): boolean {
  const hasCursor = (op.parameters ?? []).some((p) => p.in === "query" && p.name === "cursor");
  type Listed = { $ref?: string; properties?: Record<string, unknown> };
  let schema = successResponses(op)[0]?.[1].content?.["application/json"]?.schema as Listed | undefined;
  if (schema?.$ref) schema = spec.components?.schemas?.[schema.$ref.split("/").at(-1) as string] as Listed;
  return hasCursor && !!schema?.properties?.items && !!schema.properties.nextCursor;
}

function bodyKind(op: RawOp): BodyKind {
  const types = Object.keys(op.requestBody?.content ?? {});
  if (types.includes("application/json")) return "json";
  if (types.includes("multipart/form-data")) {
    // The SDKs' multipart body is the document upload's: metadata and pages.
    if (op.operationId !== "documents.create") throw new Error(`${op.operationId}: unknown multipart body`);
    return "multipart";
  }
  // The body is the file itself.
  return types.length ? "binary" : "none";
}

export function operations(spec: Spec): Operation[] {
  const out: Operation[] = [];
  for (const [path, item] of Object.entries(spec.paths)) {
    for (const m of METHODS) {
      const op = item[m];
      if (!op) continue;
      const params = op.parameters ?? [];
      const scopes = op["x-required-scopes"] ?? null;
      const body = bodyKind(op);
      out.push({
        id: op.operationId,
        method: m.toUpperCase() as Uppercase<Method>,
        path,
        tag: op.tags?.[0] ?? "default",
        summary: op.summary ?? "",
        pathParams: [...path.matchAll(/\{(\w+)\}/g)].map((x) => x[1] as string),
        queryParams: params
          .filter((p) => p.in === "query")
          .map((p) => ({ name: p.name, required: !!p.required })),
        body,
        bodyRequired: body === "multipart" || body === "binary" || !!op.requestBody?.required,
        response: responseKind(op),
        idempotent: op["x-idempotent"] ?? false,
        retrySafe: RETRY_SAFE.has(op.operationId),
        public: scopes === null,
        scopes,
        feature: op["x-feature"] ?? null,
        takenWhileOff: op["x-taken-while-off"] ?? false,
        paginated: isPaginated(spec, op),
      });
    }
  }
  // An operation named after a group of others ("me" beside "me.update") would
  // be overwritten by the group, or collide with it, in every language.
  const ids = out.map((o) => o.id);
  const clash = ids.find((id, i) => ids.indexOf(id) !== i || ids.some((other) => other.startsWith(`${id}.`)));
  if (clash) throw new Error(`Operation id ${clash} is a duplicate, or is also a group of operations`);
  const unknown = [...RETRY_SAFE].filter((id) => !ids.includes(id));
  if (unknown.length) throw new Error(`RETRY_SAFE names operations the server lacks: ${unknown.join(", ")}`);
  return out.sort((a, b) => a.id.localeCompare(b.id));
}
