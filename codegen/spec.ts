// Reads the vendored server spec into the operation table every language's
// generator works from. Nothing here is language-specific.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const ROOT = fileURLToPath(new URL("..", import.meta.url));
export const SPEC_PATH = `${ROOT}spec/openapi.json`;

const METHODS = ["get", "post", "put", "patch", "delete"] as const;
type Method = (typeof METHODS)[number];

// Writes the server documents as replay-safe without saying so in a
// machine-readable way: the server dedupes positions by sender and recordedAt,
// and an unlock only issues a fresh bearer.
const RETRY_SAFE = new Set(["positions.send", "devices.unlock"]);

export type BodyKind = "none" | "json" | "multipart";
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
}

export interface Spec {
  openapi: string;
  info: { version: string };
  "x-scope-prefix"?: string;
  paths: Record<string, Partial<Record<Method, RawOp>>>;
}

export function loadSpec(): Spec {
  return JSON.parse(readFileSync(SPEC_PATH, "utf8")) as Spec;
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

function isPaginated(op: RawOp): boolean {
  const hasCursor = (op.parameters ?? []).some((p) => p.in === "query" && p.name === "cursor");
  const schema = successResponses(op)[0]?.[1].content?.["application/json"]?.schema as
    | { properties?: Record<string, unknown> }
    | undefined;
  return hasCursor && !!schema?.properties?.items && !!schema.properties.nextCursor;
}

function bodyKind(op: RawOp): BodyKind {
  const types = Object.keys(op.requestBody?.content ?? {});
  if (types.includes("application/json")) return "json";
  if (types.includes("multipart/form-data")) return "multipart";
  // The server describes the document upload's parts in prose only.
  if (/multipart\/form-data/.test(op.description ?? "")) return "multipart";
  return "none";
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
        bodyRequired: body === "multipart" || !!op.requestBody?.required,
        response: responseKind(op),
        idempotent: op["x-idempotent"] ?? /Accepts Idempotency-Key/.test(op.description ?? ""),
        retrySafe: RETRY_SAFE.has(op.operationId),
        public: scopes === null,
        scopes,
        paginated: isPaginated(op),
      });
    }
  }
  return out.sort((a, b) => a.id.localeCompare(b.id));
}
