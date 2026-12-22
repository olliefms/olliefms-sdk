import { OPERATIONS, type OperationId, SCOPE_PREFIX } from "./generated/operations.js";

/** Who is asking: the answer of `client.me.get()`, or a list of scopes. */
export type Holder = { scopes: readonly string[]; scopePrefix?: string } | readonly string[];

/**
 * Whether these scopes let a caller use an operation, for hiding what a user
 * cannot do: `can(await client.me.get(), "loads.update")`. Several operations
 * at once ask for all of them.
 *
 * The server still decides every request. A holder of only a `:self` scope may
 * use the operation, but sees or changes their own records only: see `reach`.
 */
export function can(holder: Holder, ...operations: OperationId[]): boolean {
  return operations.every((id) => reach(holder, id) !== "none");
}

/**
 * How far an operation reaches for these scopes: `all` records, only the
 * caller's `own` (a `:self` scope), or `none`.
 */
export function reach(holder: Holder, operation: OperationId): "all" | "own" | "none" {
  const required = OPERATIONS[operation].scopes as readonly string[] | null;
  if (!required?.length) return "all";
  const { scopes, prefix } = Array.isArray(holder)
    ? { scopes: holder as readonly string[], prefix: SCOPE_PREFIX }
    : {
        scopes: (holder as { scopes: readonly string[] }).scopes,
        prefix: (holder as { scopePrefix?: string }).scopePrefix ?? SCOPE_PREFIX,
      };
  const held = new Set(scopes.map((s) => (s.startsWith(prefix) ? s.slice(prefix.length) : s)));
  const own = (s: string) => s.endsWith(":self");
  // A scope also satisfies its own :self form.
  if (required.some((s) => held.has(own(s) ? s.slice(0, -5) : s))) return "all";
  return required.some((s) => own(s) && held.has(s)) ? "own" : "none";
}
