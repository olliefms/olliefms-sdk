package org.olliefms.sdk

import kotlinx.serialization.DeserializationStrategy
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import org.olliefms.sdk.models.DocumentCreate

/** One page of a list: follow [nextCursor] for the next, or use the `…All()` flows. */
@Serializable
public data class Page<T>(
    val items: List<T>,
    val nextCursor: String? = null,
    /** How many records there are on all pages, when asked for with `total = "true"`. Null from a list or server that can't tell. */
    val total: Long? = null,
    /** The order asked for with `sort`. Null from a server that can't sort. */
    val sort: String? = null,
)

/** What the SDK knows about one server operation. */
public data class OperationMeta(
    val id: String,
    val method: String,
    val path: String,
    /** Accepts Idempotency-Key: the SDK sends one on every call. */
    val idempotent: Boolean,
    /** Safe to send again without an Idempotency-Key. */
    val retrySafe: Boolean,
    /** Needs no credential. */
    val public: Boolean,
    /** Any one of these lets the caller in; empty: any signed-in caller; null: public. */
    val scopes: List<String>?,
    /** The feature it belongs to, which a company can switch off; null: always on. */
    val feature: String? = null,
    /** A write that is taken while that feature is off, a few of them only in part: a report signed before the switch, say. */
    val takenWhileOff: Boolean = false,
)

/** How a response body is read. */
public sealed class Decode<out T> {
    public class Json<T>(public val deserializer: DeserializationStrategy<T>) : Decode<T>()
    public object Empty : Decode<Unit>()
    public object Binary : Decode<okhttp3.ResponseBody>()
}

public data class RetryPolicy(
    /** Attempts in all, including the first. */
    val maxAttempts: Int = 3,
    /** First backoff delay, doubled each attempt, with jitter. */
    val baseDelayMillis: Long = 300,
    /** Longest wait between attempts. A Retry-After longer than this ends the retries. */
    val maxDelayMillis: Long = 10_000,
) {
    public companion object {
        public val NONE: RetryPolicy = RetryPolicy(maxAttempts = 1)
    }
}

public data class RequestOptions(
    /**
     * The Idempotency-Key to send. By default the SDK makes one per call and
     * reuses it on its own retries; pass your own (and store it with the pending
     * action) to retry safely across app restarts.
     */
    val idempotencyKey: String? = null,
    /** Overrides the client's per-attempt timeout (five minutes for files, which it covers to the last byte). */
    val timeoutMillis: Long? = null,
    /** Overrides the client's retry policy. */
    val retry: RetryPolicy? = null,
    /** Extra headers for this call. */
    val headers: Map<String, String> = emptyMap(),
)

/** A page's bytes, as sent in a document upload. */
public class UploadPage(
    public val bytes: ByteArray,
    /** Sent as the part's file name. Default `page-<n>`. */
    public val filename: String? = null,
    /** The server tells the type from the bytes; this only labels the part. */
    public val contentType: String = "application/octet-stream",
)

/** A document upload: its metadata and its pages, in order. */
public class DocumentUpload(public val metadata: DocumentCreate, public val pages: List<UploadPage>) {
    init {
        require(pages.isNotEmpty()) { "A document upload needs at least one page" }
    }
}

/** How the SDK reads answers: unknown fields are ignored, and a missing nullable field is null. */
public val OllieJson: Json = Json {
    ignoreUnknownKeys = true
    explicitNulls = false
}

/**
 * How the SDK writes bodies: an optional field left at its default is not sent,
 * and a required field that may be null is sent as null.
 */
@PublishedApi
internal val RequestJson: Json = Json {
    encodeDefaults = false
    explicitNulls = true
}
