// The Kotlin emitter: @Serializable models for every schema the operations use,
// and one suspend function per operation, grouped as the operation ids are.
import type { Operation, Spec } from "./spec.js";

type JsonSchema = {
  $ref?: string;
  type?: string | string[];
  properties?: Record<string, JsonSchema>;
  required?: string[];
  items?: JsonSchema;
  enum?: unknown[];
  additionalProperties?: boolean | JsonSchema;
  allOf?: JsonSchema[];
  anyOf?: JsonSchema[];
  oneOf?: JsonSchema[];
  description?: string;
  format?: string;
};

// "patch" is a PATCH's own fields; "request" is anything else that is sent.
// There too, leaving a field out and sending null can mean different things: a
// new expense with no tripId takes the driver's current trip, one with null has none.
type Mode = "response" | "request" | "patch";

// Used in two ways, and a field left out means what null would: a plain class
// says everything. The first three are sent and answered alike (the server ignores
// an audience's name when sent); the last is a PATCH's fields (none can be null)
// and part of a new company.
const SAME_WHEN_LEFT_OUT = new Set(["PaySchedule", "V2ImportOptions", "DocumentAudience", "FeaturesPatch"]);

// Always answered now, but a missing one has a meaning of its own: from an
// older server, or a `me` an app kept from before, null says everything is on.
// Hours an older server saved must not look like a failure to the driver, who
// would send them again: null there is a server that doesn't look for it.
const MAY_BE_MISSING = new Set([
  "MeGetResponse.features",
  "HosAvailable.restBroken",
  "HosHoursEntered.restBroken",
]);

// What Page<T> holds. A page that says more than this keeps a class of its own.
const PAGE_FIELDS = ["items", "nextCursor", "total", "sort"];
const PAGE_PARAMS = ["offset", "total", "sort"];

const PKG = "org.olliefms.sdk";
const KEYWORDS = new Set([
  "as",
  "break",
  "class",
  "continue",
  "do",
  "else",
  "false",
  "for",
  "fun",
  "if",
  "in",
  "interface",
  "is",
  "null",
  "object",
  "package",
  "return",
  "super",
  "this",
  "throw",
  "true",
  "try",
  "typealias",
  "typeof",
  "val",
  "var",
  "when",
  "while",
]);

export const pascal = (s: string) =>
  s
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((w) => w[0]?.toUpperCase() + w.slice(1))
    .join("");

const camel = (s: string) => {
  const p = pascal(s);
  return p ? p[0]?.toLowerCase() + p.slice(1) : "value";
};

function ident(name: string): string {
  const safe = /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ? name : camel(name);
  return KEYWORDS.has(safe) ? `\`${safe}\`` : safe;
}

function kdoc(text: string | undefined, indent: string): string[] {
  if (!text) return [];
  const clean = text.replace(/\*\//g, "* /").replace(/\s+/g, " ").trim();
  return [`${indent}/** ${clean} */`];
}

const refName = (ref: string) => ref.split("/").at(-1) as string;

function types(s: JsonSchema): { types: string[]; nullable: boolean } {
  const t = s.type === undefined ? [] : Array.isArray(s.type) ? s.type : [s.type];
  return { types: t.filter((x) => x !== "null"), nullable: t.includes("null") };
}

// "X or null" written as a union: X. Undefined for any other schema.
function nullableOf(s: JsonSchema): JsonSchema | undefined {
  const union = s.anyOf ?? s.oneOf;
  if (!union) return undefined;
  const rest = union.filter((x) => x.type !== "null");
  return rest.length === 1 && rest.length < union.length ? rest[0] : undefined;
}

// What a schema is in Kotlin, for comparing two: not its limits, its wording, the
// values of its enum or whether it may be null. Parts of it must match in full.
function typeKey(s: JsonSchema, inner = false): string {
  const {
    enum: values,
    items,
    properties,
    required,
    additionalProperties: rest,
    $ref,
    allOf,
    anyOf,
    oneOf,
  } = s;
  return JSON.stringify([
    types(s).types,
    inner && [types(s).nullable, values],
    items && typeKey(items, true),
    properties && Object.entries(properties).map(([k, v]) => [k, typeKey(v, true)]),
    required,
    typeof rest === "object" ? typeKey(rest, true) : rest,
    $ref,
    [allOf, anyOf, oneOf].map((union) => union?.map((x) => typeKey(x, true))),
  ]);
}

// A union of objects, each closed to other fields: one class with every form's
// fields, required only where all the forms require them. Its text says the forms.
function mergeForms(s: JsonSchema): JsonSchema | undefined {
  const forms = s.anyOf ?? s.oneOf;
  if (!forms || forms.length < 2 || !forms.every((f) => f.properties && f.additionalProperties === false))
    return undefined;
  const properties: Record<string, JsonSchema> = {};
  for (const form of forms) {
    for (const [name, p] of Object.entries(form.properties ?? {})) {
      const known = properties[name];
      if (!known) {
        properties[name] = p;
        continue;
      }
      if (typeKey(known) !== typeKey(p)) throw new Error(`Two forms of one body differ in what ${name} is`);
      const texts = [...new Set([known.description, p.description].filter(Boolean))];
      properties[name] = {
        ...known,
        ...(known.type ? { type: types(known).nullable ? known.type : p.type } : {}),
        ...(texts.length ? { description: texts.join(". Or: ") } : {}),
        ...(known.enum && p.enum ? { enum: [...new Set([...known.enum, ...p.enum])] } : { enum: undefined }),
      };
    }
  }
  const required = Object.keys(properties).filter((k) => forms.every((f) => f.required?.includes(k)));
  // With the values a field takes in this form, where another form's differ.
  const field = (f: JsonSchema, name: string) => {
    const values = f.properties?.[name]?.enum;
    if (!values || values.length === properties[name]?.enum?.length) return name;
    return `${name} ${values.map((v) => JSON.stringify(v)).join(" | ")}`;
  };
  const form = (f: JsonSchema) => {
    const names = Object.keys(f.properties ?? {});
    const list = (needed: boolean) =>
      names
        .filter((k) => !!f.required?.includes(k) === needed)
        .map((k) => field(f, k))
        .join(", ");
    return list(false) ? `${list(true)} (and may have ${list(false)})` : list(true);
  };
  const text = `Fill in one form only. ${forms.map((f, i) => `${i ? "Or" : "Either"}: ${form(f)}`).join(". ")}.`;
  return {
    type: "object",
    properties,
    required,
    description: s.description ? `${s.description}. ${text}` : text,
  };
}

const constantName = (v: string) =>
  v
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[^A-Za-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .replace(/^(\d)/, "_$1")
    .toUpperCase() || "EMPTY";

export class KotlinModels {
  private readonly classes = new Map<string, string>();
  // What each class was made from: one name must never stand for two shapes.
  private readonly shapes = new Map<string, string>();
  private readonly requestSeen = new Set<string>();

  constructor(private readonly spec: Spec) {}

  component(name: string): JsonSchema {
    const s = this.spec.components?.schemas?.[name] as JsonSchema | undefined;
    if (!s) throw new Error(`No schema ${name}`);
    return s;
  }

  // An allOf of one schema and a description-only part is that schema.
  // Otherwise the parts' properties are merged.
  private flatten(s: JsonSchema): JsonSchema {
    if (!s.allOf) return mergeForms(s) ?? s;
    const parts = s.allOf.filter((p) => p.$ref || p.properties || p.type);
    if (parts.length === 1 && parts[0]?.$ref)
      return { ...parts[0], description: s.description ?? s.allOf[1]?.description };
    const merged: JsonSchema = { type: "object", properties: {}, required: [], description: s.description };
    for (const part of parts) {
      const p = this.flatten(part.$ref ? this.component(refName(part.$ref)) : part);
      Object.assign(merged.properties as object, p.properties);
      merged.required?.push(...(p.required ?? []));
    }
    return merged;
  }

  /** The Kotlin type for a schema; nested objects become classes named from `context`. */
  typeOf(schema: JsonSchema, context: string, mode: Mode): string {
    const s = this.flatten(schema);
    if (s.$ref) {
      const name = refName(s.$ref);
      const target = this.flatten(this.component(name));
      // A named map, list, enum or union is written as what it is.
      if (!target.properties || !Object.keys(target.properties).length)
        return this.typeOf(target, name, mode);
      this.emitClass(name, target, mode);
      return name;
    }
    const only = nullableOf(s);
    if (only) return this.typeOf(only, context, mode);
    if (s.anyOf || s.oneOf) return "JsonElement";
    const { types: t } = types(s);
    const base = t[0];
    switch (base) {
      case "string":
        return "String";
      case "integer":
        return "Long";
      case "number":
        return "Double";
      case "boolean":
        return "Boolean";
      case "array":
        return `List<${s.items ? this.elementOf(s.items, `${context}Item`, mode) : "JsonElement"}>`;
      case "object":
      case undefined: {
        if (s.properties && Object.keys(s.properties).length) {
          // A component's name is the component's, also when a field's path spells the same.
          const name = this.spec.components?.schemas?.[context] ? `${context}Info` : context;
          this.emitClass(name, s, mode);
          return name;
        }
        if (typeof s.additionalProperties === "object") {
          return `Map<String, ${this.elementOf(s.additionalProperties, `${context}Value`, mode)}>`;
        }
        return base === "object" ? "JsonObject" : "JsonElement";
      }
      default:
        return "JsonElement";
    }
  }

  // A list's or map's element, which may itself be null.
  private elementOf(s: JsonSchema, context: string, mode: Mode): string {
    const t = this.typeOf(s, context, mode);
    return this.isNullable(s) && t !== "JsonElement" ? `${t}?` : t;
  }

  private isNullable(raw: JsonSchema): boolean {
    const s = this.flatten(raw);
    if (types(raw).nullable || types(s).nullable || nullableOf(s)) return true;
    if (!s.$ref) return false;
    return this.isNullable(this.component(refName(s.$ref)));
  }

  private emitClass(name: string, schema: JsonSchema, mode: Mode) {
    const plain = SAME_WHEN_LEFT_OUT.has(name);
    const clearable =
      !plain &&
      Object.entries(schema.properties ?? {}).some(
        ([prop, p]) => !schema.required?.includes(prop) && this.isNullable(p),
      );
    const kind = plain
      ? "plain"
      : mode === "patch"
        ? "partial"
        : mode === "request" && clearable
          ? "clearable"
          : "plain";
    const shape = JSON.stringify([kind, schema.properties, schema.required]);
    const known = this.shapes.get(name);
    if (known !== undefined) {
      if (known !== shape) throw new Error(`Two different schemas would both be the class ${name}`);
      // Known from an answer, it has not been looked into as something sent.
      if (mode !== "request" || this.requestSeen.has(name)) return;
      this.requestSeen.add(name);
      for (const [prop, raw] of Object.entries(this.flatten(schema).properties ?? {}))
        this.typeOf(raw, `${name}${pascal(prop)}`, mode);
      return;
    }
    this.shapes.set(name, shape);
    if (mode === "request") this.requestSeen.add(name);
    const s = this.flatten(schema);
    const required = new Set(s.required ?? []);
    const lines: string[] = [...kdoc(s.description, ""), "@Serializable", `public data class ${name}(`];
    const enums: string[] = [];
    for (const [prop, raw] of Object.entries(s.properties ?? {})) {
      const p = this.flatten(raw);
      const nullable = this.isNullable(raw);
      let t = this.typeOf(raw, `${name}${pascal(prop)}`, mode === "patch" ? "request" : mode);
      const values = this.enumOf(p) ?? (p.items && this.enumOf(p.items));
      if (values) enums.push(this.enumConstants(name, prop, values));
      lines.push(...kdoc(p.description ?? raw.description, "    "));
      const serialName = ident(prop) !== prop ? `@SerialName(${JSON.stringify(prop)}) ` : "";
      if (required.has(prop) && !MAY_BE_MISSING.has(`${name}.${prop}`)) {
        lines.push(`    ${serialName}val ${ident(prop)}: ${t}${nullable ? "?" : ""},`);
      } else if (kind === "partial" || (kind === "clearable" && nullable)) {
        t = nullable ? `${t}?` : t;
        lines.push(`    ${serialName}val ${ident(prop)}: Opt<${t}> = Opt.Absent,`);
      } else {
        lines.push(`    ${serialName}val ${ident(prop)}: ${t}? = null,`);
      }
    }
    lines.push(")");
    const out = [...lines];
    if (enums.length) out.push("", ...enums);
    this.classes.set(name, out.join("\n"));
  }

  // The words a field may hold: null, which many list too, is not one of them.
  private enumOf(schema: JsonSchema): string[] | undefined {
    const s = nullableOf(schema) ?? schema;
    const values = (s.$ref ? this.component(refName(s.$ref)) : s).enum?.filter((v) => v !== null);
    return values?.length && values.every((v) => typeof v === "string") ? (values as string[]) : undefined;
  }

  // Enums stay strings, so a value added by a newer server still decodes.
  private enumConstants(owner: string, prop: string, values: string[]): string {
    const name = `${owner}${pascal(prop)}Values`;
    const body = values.map((v) => `    public const val ${constantName(v)}: String = ${JSON.stringify(v)}`);
    return [
      `/** Values of [${owner}.${ident(prop).replace(/`/g, "")}]. */`,
      `public object ${name} {`,
      ...body,
      "}",
    ].join("\n");
  }

  render(): string {
    return [
      `package ${PKG}.models`,
      "",
      `import ${PKG}.Opt`,
      "import kotlinx.serialization.SerialName",
      "import kotlinx.serialization.Serializable",
      "import kotlinx.serialization.json.JsonElement",
      "import kotlinx.serialization.json.JsonObject",
      "",
      ...[...this.classes.entries()].sort(([a], [b]) => a.localeCompare(b)).flatMap(([, code]) => [code, ""]),
    ].join("\n");
  }
}

type RawOp = {
  parameters?: { in: string; name: string; required?: boolean; schema?: JsonSchema; description?: string }[];
  requestBody?: { content?: Record<string, { schema?: JsonSchema }> };
  responses: Record<string, { content?: Record<string, { schema?: JsonSchema }> }>;
};

function rawOp(spec: Spec, op: Operation): RawOp {
  return (spec.paths[op.path] as Record<string, RawOp>)[op.method.toLowerCase()] as RawOp;
}

function paramType(s: JsonSchema | undefined): string {
  const t = types(s ?? {}).types[0];
  if (t === "integer") return "Long";
  if (t === "number") return "Double";
  if (t === "boolean") return "Boolean";
  if (t === "array") return "List<String>";
  return "String";
}

// What each stream yields, and what reads it from a frame: hand-written in
// Streams.kt, since a frame may split its record over the frame's own fields.
const STREAM_ITEMS: Record<string, { type: string; decode: string }> = {
  "events.stream": { type: "StreamEvent", decode: "StreamEvent::fromFrame" },
  "notifications.stream": { type: "NotificationEvent", decode: "NotificationEvent::fromFrame" },
  "me.changesStream": { type: "TabletVersions", decode: "::versionsFromFrame" },
};

type Tree = { ops: Operation[]; children: Map<string, Tree> };

export function kotlinOperations(spec: Spec, ops: Operation[], models: KotlinModels): string {
  const tree: Tree = { ops: [], children: new Map() };
  for (const op of ops) {
    let node = tree;
    for (const part of op.id.split(".").slice(0, -1)) {
      if (!node.children.has(part)) node.children.set(part, { ops: [], children: new Map() });
      node = node.children.get(part) as Tree;
    }
    node.ops.push(op);
  }

  const prefix = spec["x-scope-prefix"] ?? "";
  const bareScope = (x: string) => (x.startsWith(prefix) ? x.slice(prefix.length) : x);
  const classes: string[] = [];
  const meta: string[] = [];

  // An event stream: a Flow that reconnects and resumes (Streams.kt).
  const stream = (op: Operation): string[] => {
    const raw = rawOp(spec, op);
    const query = (raw.parameters ?? []).filter((p) => p.in === "query");
    const args = query.map((q) => `${ident(q.name)}: ${paramType(q.schema)}? = null`);
    const pairs = query.map((q) => `${JSON.stringify(q.name)} to ${ident(q.name)}`);
    const item = STREAM_ITEMS[op.id];
    if (!item) throw new Error(`${op.id}: no Kotlin type for this stream's items`);
    return [
      ...kdoc(
        `${op.summary || op.id} (\`${op.method} ${op.path}\`), reconnecting and resuming until the collector stops.`,
        "    ",
      ),
      `    public fun ${ident(op.id.split(".").at(-1) as string)}(${[...args, "options: StreamOptions = StreamOptions()"].join(", ")}): Flow<${item.type}> =`,
      `        t.stream(Operations.${camel(op.id)}, listOf(${pairs.join(", ")}), options, ${item.decode})`,
    ];
  };

  const method = (op: Operation): string[] => {
    const raw = rawOp(spec, op);
    const opName = pascal(op.id);
    const fn = ident(op.id.split(".").at(-1) as string);
    const metaName = camel(op.id);
    meta.push(
      `    public val ${metaName}: OperationMeta = OperationMeta(${[
        JSON.stringify(op.id),
        JSON.stringify(op.method),
        JSON.stringify(op.path),
        `idempotent = ${op.idempotent}`,
        `retrySafe = ${op.retrySafe}`,
        `public = ${op.public}`,
        `scopes = ${op.scopes ? `listOf(${op.scopes.map((x) => JSON.stringify(bareScope(x))).join(", ")})` : "null"}`,
        ...(op.feature ? [`feature = ${JSON.stringify(op.feature)}`] : []),
        ...(op.takenWhileOff ? ["takenWhileOff = true"] : []),
      ].join(", ")})`,
    );
    if (op.response === "sse") return stream(op);
    const args: string[] = [];
    const pathArgs = op.pathParams.map((p) => {
      const s = raw.parameters?.find((x) => x.in === "path" && x.name === p)?.schema;
      args.push(`${ident(p)}: ${paramType(s)}`);
      return `${JSON.stringify(p)} to ${ident(p)}.toString()`;
    });
    let body = "null";
    if (op.body === "json") {
      const schema = raw.requestBody?.content?.["application/json"]?.schema ?? {};
      const t = models.typeOf(schema, `${opName}Request`, op.method === "PATCH" ? "patch" : "request");
      args.push(`body: ${t}${op.bodyRequired ? "" : "? = null"}`);
      body = op.bodyRequired ? `t.encode(body)` : `body?.let { t.encode(it) }`;
    } else if (op.body === "multipart") {
      const schema = raw.requestBody?.content?.["multipart/form-data"]?.schema;
      models.typeOf(schema?.properties?.metadata ?? {}, "DocumentCreate", "request");
      args.push("upload: DocumentUpload");
      body = "upload";
    } else if (op.body === "binary") {
      args.push("file: RequestBody");
      body = "file";
    }
    // Those of the page come last: they were added to lists that had callers by position.
    const late = (name: string) => (op.paginated ? PAGE_PARAMS.indexOf(name) : -1);
    const queryParams = (raw.parameters ?? [])
      .filter((p) => p.in === "query")
      .sort((a, b) => late(a.name) - late(b.name));
    const query = queryParams.map((q) => {
      args.push(`${ident(q.name)}: ${paramType(q.schema)}${q.required ? "" : "? = null"}`);
      return `${JSON.stringify(q.name)} to ${ident(q.name)}`;
    });
    args.push("options: RequestOptions = RequestOptions()");

    const ok = Object.entries(raw.responses).find(([c]) => c.startsWith("2"))?.[1];
    const resSchema = ok?.content?.["application/json"]?.schema;
    let ret: string;
    let decode: string;
    let itemType: string | undefined;
    if (op.response === "json" && resSchema) {
      if (op.paginated) {
        const page = resSchema.$ref ? models.component(refName(resSchema.$ref)) : resSchema;
        itemType = models.typeOf(page.properties?.items?.items ?? {}, `${opName}Item`, "response");
        // A page that says more than its items (a ledger's balances) keeps its own class.
        const extra = Object.keys(page.properties ?? {}).some((k) => !PAGE_FIELDS.includes(k));
        ret = extra ? models.typeOf(resSchema, `${opName}Response`, "response") : `Page<${itemType}>`;
      } else {
        ret = models.typeOf(resSchema, `${opName}Response`, "response");
      }
      decode = `Decode.Json(serializer<${ret}>())`;
    } else if (op.response === "binary") {
      ret = "ResponseBody";
      decode = "Decode.Binary";
    } else {
      ret = "Unit";
      decode = "Decode.Empty";
    }
    const call = `t.call(Operations.${metaName}, mapOf(${pathArgs.join(", ")}), listOf(${query.join(", ")}), ${body}, ${decode}, options)`;
    const lines = [
      ...kdoc(
        `${op.summary || op.id} (\`${op.method} ${op.path}\`)${op.idempotent ? ". Sends an Idempotency-Key." : ""}`,
        "    ",
      ),
      `    public suspend fun ${fn}(${args.join(", ")}): ${ret} =`,
      `        ${call}`,
    ];
    if (op.paginated && itemType) {
      // The flow sees to the place in the list itself, and has no use for the count.
      const own = ["cursor", "offset", "total"];
      const pagedArgs = args.filter((a) => ![...own, "options"].includes(a.split(":")[0] as string));
      const pagedQuery = query.filter((q) => !own.some((name) => q.startsWith(`"${name}" `)));
      lines.push(
        "",
        `    /** Every item of ${op.id}, page by page. */`,
        `    public fun ${fn}All(${[...pagedArgs, "options: RequestOptions = RequestOptions()"].join(", ")}): Flow<${itemType}> =`,
        `        t.paginate(Operations.${metaName}, mapOf(${pathArgs.join(", ")}), listOf(${pagedQuery.join(", ")}), serializer<Page<${itemType}>>(), options)`,
      );
    }
    return lines;
  };

  const emit = (name: string, node: Tree, doc: string, isRoot: boolean) => {
    const lines: string[] = [`/** ${doc} */`];
    lines.push(
      isRoot
        ? `public open class ${name} internal constructor(private val t: Transport) {`
        : `public class ${name} internal constructor(private val t: Transport) {`,
    );
    for (const [child, sub] of [...node.children].sort(([a], [b]) => a.localeCompare(b))) {
      const childName = `${isRoot ? "" : name.replace(/Api$/, "")}${pascal(child)}Api`;
      emit(childName, sub, `Operations under \`${child}\`.`, false);
      lines.push(`    public val ${ident(child)}: ${childName} = ${childName}(t)`);
    }
    for (const op of node.ops) lines.push("", ...method(op));
    lines.push("}");
    classes.push(lines.join("\n"));
  };
  emit("OllieApi", tree, "Every server operation, grouped as the operation ids are.", true);

  return [
    `package ${PKG}`,
    "",
    `import ${PKG}.models.*`,
    "import kotlinx.coroutines.flow.Flow",
    "import kotlinx.serialization.json.JsonElement",
    "import kotlinx.serialization.json.JsonObject",
    "import kotlinx.serialization.serializer",
    "import okhttp3.RequestBody",
    "import okhttp3.ResponseBody",
    "",
    "/** What the SDK knows about each server operation. */",
    "public object Operations {",
    ...meta,
    "}",
    "",
    ...classes.reverse().flatMap((c) => [c, ""]),
  ].join("\n");
}
