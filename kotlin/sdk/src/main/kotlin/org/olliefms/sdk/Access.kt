package org.olliefms.sdk

/** How far an operation reaches for a caller's scopes. */
public enum class Reach {
    /** Every record. */
    ALL,

    /** Only the caller's own records (a `:self` scope). */
    OWN,
    NONE,
}

/**
 * How far an operation reaches for these scopes, for hiding what a user cannot
 * do. [scopes] and [scopePrefix] are those of `client.me.get()`. The server
 * still decides every request.
 */
public fun OperationMeta.reach(scopes: Collection<String>, scopePrefix: String): Reach {
    val required = this.scopes
    if (required.isNullOrEmpty()) return Reach.ALL
    val held = scopes.mapTo(HashSet()) { it.removePrefix(scopePrefix) }
    // A scope also satisfies its own :self form.
    if (required.any { it.removeSuffix(":self") in held }) return Reach.ALL
    return if (required.any { it in held }) Reach.OWN else Reach.NONE
}
