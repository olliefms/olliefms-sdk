import { OPERATIONS, type OperationId, SCOPE_PREFIX } from "./generated/operations.js";

/** Who is asking: the answer of `client.me.get()`, or a list of scopes. */
export type Holder =
  | { scopes: readonly string[]; scopePrefix?: string; features?: readonly string[] }
  | readonly string[];

/**
 * Whether these scopes let a caller use an operation, for hiding what a user
 * cannot do: `can(await client.me.get(), "loads.update")`. Several operations
 * at once ask for all of them.
 *
 * False too for a write that belongs to a feature the company switched off.
 * What such a feature holds can still be read: `featureOn` says what to hide.
 *
 * The server still decides every request. A holder of only a `:self` scope may
 * use the operation, but sees or changes their own records only: see `reach`.
 */
export function can(holder: Holder, ...operations: OperationId[]): boolean {
  return operations.every((id) => reach(holder, id) !== "none");
}

/**
 * How far an operation reaches for these scopes: `all` records, only the
 * caller's `own` (a `:self` scope), or `none`, which is also the answer for a
 * write the server refuses because its feature is switched off.
 */
export function reach(holder: Holder, operation: OperationId): "all" | "own" | "none" {
  const { method, takenWhileOff } = OPERATIONS[operation];
  if (method !== "GET" && !takenWhileOff && !featureOn(holder, operation)) return "none";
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

/**
 * Whether the company has the feature an operation belongs to switched on, for
 * leaving out what it has no use for: `featureOn(me, "ifta.returns.get")`.
 * Operations of no feature are always on, and so is everything where the
 * features are not known: a list of scopes, or a server older than the switches.
 */
export function featureOn(holder: Holder, operation: OperationId): boolean {
  const { feature } = OPERATIONS[operation];
  const on = Array.isArray(holder) ? undefined : (holder as { features?: readonly string[] }).features;
  return feature === null || !on || on.includes(feature);
}
