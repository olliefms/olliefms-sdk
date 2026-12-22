package org.olliefms.sdk

import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonPrimitive

private const val PROBLEM_BASE = "https://olliefms.org/problems/"

/** Base class of every error the SDK throws. */
public open class OllieException(message: String, cause: Throwable? = null) : Exception(message, cause)

/** One field the server refused, by its path in the body or query, such as `stops.0.facilityId`. */
public data class FieldError(val path: String, val message: String)

private fun fieldErrors(problem: JsonObject?): List<FieldError> = (problem?.get("errors") as? JsonArray).orEmpty().mapNotNull {
    val o = it as? JsonObject
    val path = (o?.get("path") as? JsonPrimitive)?.contentOrNull
    val message = (o?.get("message") as? JsonPrimitive)?.contentOrNull
    if (path != null && message != null) FieldError(path, message) else null
}

/** The server answered with an error status (an RFC 9457 problem document when it has one). */
public class OllieApiException(
    public val operationId: String,
    public val status: Int,
    /** The parsed problem document, or null when the body was not JSON. */
    public val body: JsonElement?,
    /** The raw body text. */
    public val text: String,
    /** How long the server asked to wait before trying again (Retry-After), when it did. */
    public val retryAfterMillis: Long? = null,
) : OllieException(describe(operationId, status, body)) {
    private val problem: JsonObject? = body as? JsonObject

    /** The full problem type URI, when the server sent one. */
    public val type: String? = problem?.get("type")?.jsonPrimitive?.contentOrNull
    public val title: String? = problem?.get("title")?.jsonPrimitive?.contentOrNull
    public val detail: String? = problem?.get("detail")?.jsonPrimitive?.contentOrNull

    /**
     * The problem's short code, such as `insufficient_scope`, `not-found` or
     * `idempotency-mismatch`: the type without the https://olliefms.org/problems/ prefix.
     */
    public val code: String = type?.removePrefix(PROBLEM_BASE) ?: "http-$status"

    /** Which fields were refused, for a `validation` error: show each beside its input. */
    public val fields: List<FieldError> = fieldErrors(problem)

    private companion object {
        fun describe(operationId: String, status: Int, body: JsonElement?): String {
            val o = body as? JsonObject
            val text = o?.get("detail")?.jsonPrimitive?.contentOrNull
                ?: o?.get("title")?.jsonPrimitive?.contentOrNull
                ?: "request failed"
            val named = fieldErrors(o).joinToString("; ") { "${it.path}: ${it.message}" }
            return "$operationId: $status $text" + if (named.isEmpty()) "" else " ($named)"
        }
    }
}

/** The request never got an answer: DNS, connection, TLS, or a reset. */
public class OllieNetworkException(public val operationId: String, cause: Throwable) :
    OllieException("$operationId: network error: ${cause.message}", cause)

/** The request took longer than its timeout. */
public class OllieTimeoutException(public val operationId: String, public val timeoutMillis: Long) :
    OllieException("$operationId: no answer within $timeoutMillis ms")

/** Getting or renewing a token failed. */
public class OllieAuthException(
    message: String,
    public val status: Int? = null,
    cause: Throwable? = null,
    /** The OAuth error code, such as `invalid_grant`; `signed_out` when there is nothing to renew. */
    public val code: String? = null,
) : OllieException(message, cause) {
    /** The user's sign-in is over: only signing in again helps. */
    public val signedOut: Boolean get() = code == "signed_out" || code == "invalid_grant"
}
