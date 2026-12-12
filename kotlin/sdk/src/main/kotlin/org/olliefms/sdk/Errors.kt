package org.olliefms.sdk

import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonPrimitive

private const val PROBLEM_BASE = "https://olliefms.org/problems/"

/** Base class of every error the SDK throws. */
public open class OllieException(message: String, cause: Throwable? = null) : Exception(message, cause)

/** The server answered with an error status (an RFC 9457 problem document when it has one). */
public class OllieApiException(
    public val operationId: String,
    public val status: Int,
    /** The parsed problem document, or null when the body was not JSON. */
    public val body: JsonElement?,
    /** The raw body text. */
    public val text: String,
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

    private companion object {
        fun describe(operationId: String, status: Int, body: JsonElement?): String {
            val o = body as? JsonObject
            val text = o?.get("detail")?.jsonPrimitive?.contentOrNull
                ?: o?.get("title")?.jsonPrimitive?.contentOrNull
                ?: "request failed"
            return "$operationId: $status $text"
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
public class OllieAuthException(message: String, public val status: Int? = null, cause: Throwable? = null) :
    OllieException(message, cause)
