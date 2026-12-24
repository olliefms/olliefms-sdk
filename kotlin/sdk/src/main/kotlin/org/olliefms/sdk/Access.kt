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
 * do. [scopes], [scopePrefix] and [features] are those of `client.me.get()`.
 * With [features], a write that belongs to one the company switched off reaches
 * nothing. The server still decides every request.
 */
public fun OperationMeta.reach(scopes: Collection<String>, scopePrefix: String, features: Collection<String>? = null): Reach {
    if (method != "GET" && !takenWhileOff && !featureOn(features)) return Reach.NONE
    val required = this.scopes
    if (required.isNullOrEmpty()) return Reach.ALL
    val held = scopes.mapTo(HashSet()) { it.removePrefix(scopePrefix) }
    // A scope also satisfies its own :self form.
    if (required.any { it.removeSuffix(":self") in held }) return Reach.ALL
    return if (required.any { it in held }) Reach.OWN else Reach.NONE
}

/**
 * Whether the company has the feature this belongs to switched on, for leaving
 * out what it has no use for. [features] are those of `client.me.get()`. What a
 * feature that is off holds can still be read. Null, from an older server: all on.
 */
public fun OperationMeta.featureOn(features: Collection<String>?): Boolean = feature == null || features == null || feature in features
