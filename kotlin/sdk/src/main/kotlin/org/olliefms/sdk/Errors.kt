package org.olliefms.sdk

import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull

private const val PROBLEM_BASE = "https://olliefms.org/problems/"

/** Base class of every error the SDK throws. */
public open class OllieException(message: String, cause: Throwable? = null) : Exception(message, cause)

/** One field the server refused, by its path in the body or query, such as `stops.0.facilityId`. */
public data class FieldError(val path: String, val message: String)

// A proxy's error may have anything under these names.
private fun JsonObject?.text(key: String): String? = (this?.get(key) as? JsonPrimitive)?.contentOrNull

private fun fieldErrors(problem: JsonObject?): List<FieldError> = (problem?.get("errors") as? JsonArray).orEmpty().mapNotNull {
    val o = it as? JsonObject
    val path = (o?.get("path") as? JsonPrimitive)?.contentOrNull
    val message = (o?.get("message") as? JsonPrimitive)?.contentOrNull
    if (path != null && message != null) FieldError(path, message) else null
}

private fun code(problem: JsonObject?): String? = problem.text("type")?.removePrefix(PROBLEM_BASE)

/** The short code of a problem document, as [OllieApiException.code]; null for any other answer. */
internal fun problemCode(contentType: String?, text: String): String? =
    if (contentType?.startsWith("application/problem+json", ignoreCase = true) != true) null
    else code(runCatching { OllieJson.parseToJsonElement(text) }.getOrNull() as? JsonObject)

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
    public val type: String? = problem.text("type")
    public val title: String? = problem.text("title")
    public val detail: String? = problem.text("detail")

    /**
     * The problem's short code, such as `insufficient_scope`, `not-found` or
     * `idempotency-mismatch`: the type without the https://olliefms.org/problems/ prefix.
     */
    public val code: String = code(problem) ?: "http-$status"

    /** Which fields were refused, for a `validation` error: show each beside its input. */
    public val fields: List<FieldError> = fieldErrors(problem)

    private companion object {
        fun describe(operationId: String, status: Int, body: JsonElement?): String {
            val o = body as? JsonObject
            val text = o.text("detail")
                ?: o.text("title")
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

/**
 * The server's success was not the answer the API describes: usually something
 * in between answered instead, such as a network's sign-in page.
 */
public class OllieResponseException(public val operationId: String, cause: Throwable) :
    OllieException("$operationId: the answer is not what this operation gives: ${cause.message}", cause)

/** Getting or renewing a token failed. */
public class OllieAuthException(
    message: String,
    public val status: Int? = null,
    cause: Throwable? = null,
    /**
     * The OAuth error code, such as `invalid_grant`; `signed_out` when there is
     * nothing to renew. For a truck device's unlock, the problem's code, such as
     * `company-closed`. Null when the answer gave none.
     */
    public val code: String? = null,
) : OllieException(message, cause) {
    /** The user's sign-in is over: only signing in again helps. */
    public val signedOut: Boolean get() = code == "signed_out" || code == "invalid_grant"
}
