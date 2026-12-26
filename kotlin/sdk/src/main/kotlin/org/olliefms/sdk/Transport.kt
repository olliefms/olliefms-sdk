package org.olliefms.sdk

import java.io.IOException
import java.io.InterruptedIOException
import java.util.UUID
import java.util.concurrent.TimeUnit
import kotlin.coroutines.resumeWithException
import kotlin.random.Random
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.asExecutor
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.serialization.KSerializer
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.serializer
import okhttp3.Call
import okhttp3.Callback
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.MediaType
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.MultipartBody
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okio.BufferedSink
import org.olliefms.sdk.auth.TokenProvider
import org.olliefms.sdk.models.DocumentCreate

private val JSON_MEDIA = "application/json".toMediaType()
private val RETRY_STATUS = setOf(429, 502, 503, 504)

/** Sends a call and suspends until it answers; cancelling the coroutine cancels the call. */
internal suspend fun Call.await(): Response = suspendCancellableCoroutine { cont ->
    cont.invokeOnCancellation { cancel() }
    enqueue(object : Callback {
        override fun onResponse(call: Call, response: Response) {
            cont.resume(response) { _, _, _ ->
                call.cancel()
                response.closeQuietly()
            }
        }

        override fun onFailure(call: Call, e: IOException) {
            cont.resumeWithException(e)
        }
    })
}

// Closing may read what is left of an answer from the network, which Android
// forbids on the main thread, and after a cancelled read it may throw.
internal fun Response.closeQuietly() {
    Dispatchers.IO.asExecutor().execute { runCatching { close() } }
}

/** Sends a call and reads its whole answer as text, off the caller's thread. */
internal suspend fun Call.awaitText(): Pair<Response, String> = await().let { it to readText(it) }

// Cancelled through the call, which is safe from any thread; closing the body
// under a read is not.
internal suspend fun Call.readText(res: Response): String = blocking({ cancel() }) { res.use { it.body?.string().orEmpty() } }

/** Runs a blocking read on an IO thread; cancelling the coroutine runs [abort], which must make it end. */
internal suspend fun <T> blocking(abort: () -> Unit, read: () -> T): T = suspendCancellableCoroutine { cont ->
    cont.invokeOnCancellation { abort() }
    Dispatchers.IO.asExecutor().execute {
        cont.resumeWith(runCatching(read))
    }
}

/** The low-level client: builds, signs, sends and retries one server operation. */
public class Transport internal constructor(
    baseUrl: String,
    private val auth: TokenProvider?,
    @PublishedApi internal val http: OkHttpClient,
    private val timeoutMillis: Long?,
    private val retry: RetryPolicy,
    private val headers: Map<String, String>,
) {
    private val base: HttpUrl = baseUrl.trimEnd('/').toHttpUrl()

    private val json: kotlinx.serialization.json.Json = OllieJson

    // A stream is silent for up to 25 seconds at a time and lasts for as long as
    // it is collected; Streams.kt keeps its own idle limit.
    internal val streamHttp: OkHttpClient by lazy {
        http.newBuilder().readTimeout(0, TimeUnit.MILLISECONDS).callTimeout(0, TimeUnit.MILLISECONDS).build()
    }

    /** Encodes a request body with the SDK's JSON settings. */
    public inline fun <reified T> encode(value: T): JsonElement = RequestJson.encodeToJsonElement(serializer<T>(), value)

    /** The URL of an operation, with its path parameters filled in. */
    public fun url(op: OperationMeta, path: Map<String, String>, query: List<Pair<String, Any?>>): HttpUrl {
        val b = base.newBuilder()
        for (segment in op.path.trim('/').split('/')) {
            val name = if (segment.startsWith('{')) segment.removeSurrounding("{", "}") else null
            if (name != null) {
                val value = path[name] ?: throw IllegalArgumentException("${op.id}: missing path parameter $name")
                // A URL resolves dots: "..", from a link or an input, would reach another operation.
                require(value !in setOf("", ".", "..")) { "${op.id}: \"$value\" cannot be a $name" }
                b.addPathSegment(value)
            } else {
                b.addPathSegment(segment)
            }
        }
        for ((key, value) in query) {
            when (value) {
                null -> {}
                // An empty list goes out empty, for the server to refuse: left out, it would match everything.
                is Iterable<*> -> value.filterNotNull().ifEmpty { listOf("") }.forEach { b.addQueryParameter(key, it.toString()) }
                else -> b.addQueryParameter(key, value.toString())
            }
        }
        return b.build()
    }

    private fun bodyOf(body: Any?): RequestBody? = when (body) {
        null -> null
        is RequestBody -> body
        is JsonElement -> json.encodeToString(JsonElement.serializer(), body).toRequestBody(JSON_MEDIA)
        is DocumentUpload -> MultipartBody.Builder().setType(MultipartBody.FORM).apply {
            addFormDataPart(
                "metadata",
                null,
                RequestJson.encodeToString(DocumentCreate.serializer(), body.metadata).toRequestBody(JSON_MEDIA),
            )
            body.pages.forEachIndexed { i, page ->
                addFormDataPart(
                    "page",
                    page.filename ?: "page-${i + 1}",
                    page.bytes.toRequestBody(page.contentType.toMediaType()),
                )
            }
        }.build()
        else -> throw IllegalArgumentException("Unsupported body ${body::class}")
    }

    /** Calls one operation. Generated methods call this; it can also call any operation by its [OperationMeta]. */
    public suspend fun <T> call(
        op: OperationMeta,
        path: Map<String, String>,
        query: List<Pair<String, Any?>>,
        body: Any?,
        decode: Decode<T>,
        options: RequestOptions = RequestOptions(),
    ): T {
        // Dropping it quietly would leave a caller believing a repeat is safe.
        require(options.idempotencyKey == null || op.idempotent) { "${op.id} takes no Idempotency-Key" }
        val url = url(op, path, query)
        val policy = options.retry ?: retry
        val idempotencyKey = if (op.idempotent) options.idempotencyKey ?: UUID.randomUUID().toString() else null
        // A body read from a stream is gone once sent: a second try would send nothing.
        val sentOnce = body is RequestBody && body.isOneShot()
        val canRetry = !sentOnce && (op.method == "GET" || idempotencyKey != null || op.retrySafe)
        val file = body is DocumentUpload || body is RequestBody || decode is Decode.Binary
        val timeout = options.timeoutMillis ?: timeoutMillis ?: if (file) 300_000L else 30_000L
        var reauthed = false
        var attempt = 1
        while (true) {
            val rb = Request.Builder().url(url).header("Accept", "application/json, application/problem+json")
            (headers + options.headers).forEach { (k, v) -> rb.header(k, v) }
            val token = try {
                if (op.public) null else auth?.getToken()
            } catch (e: IOException) {
                // Nothing was sent yet, so even a write may try again.
                if (attempt >= policy.maxAttempts) throw OllieNetworkException(op.id, e)
                delay(backoff(policy, attempt++))
                continue
            }
            if (idempotencyKey != null) rb.header("Idempotency-Key", idempotencyKey)
            if (token != null) rb.header("Authorization", "Bearer $token")
            val requestBody = bodyOf(body) ?: if (op.method in setOf("POST", "PUT", "PATCH")) ByteArray(0).toRequestBody() else null
            rb.method(op.method, if (canRetry) requestBody else requestBody?.let(::SentOnce))

            // The caller reads a file, for as long as it takes: only silence ends it.
            val call = if (decode is Decode.Binary) {
                http.newBuilder().callTimeout(0, TimeUnit.MILLISECONDS).readTimeout(timeout, TimeUnit.MILLISECONDS).build().newCall(rb.build())
            } else {
                http.newCall(rb.build()).apply { timeout().timeout(timeout, TimeUnit.MILLISECONDS) }
            }
            // The body is read inside the attempt: an answer cut off half way is a
            // network error like any other. A file is handed over unread.
            val res: Response
            val text: String?
            try {
                res = call.await()
                text = if (res.isSuccessful && decode is Decode.Binary) null else call.readText(res)
            } catch (e: IOException) {
                val failure = if (e is InterruptedIOException) OllieTimeoutException(op.id, timeout) else OllieNetworkException(op.id, e)
                if (canRetry && attempt < policy.maxAttempts) {
                    delay(backoff(policy, attempt))
                    attempt++
                    continue
                }
                throw failure
            }

            if (res.isSuccessful) {
                @Suppress("UNCHECKED_CAST")
                return when (decode) {
                    is Decode.Binary -> res.body as T
                    is Decode.Empty -> Unit as T
                    is Decode.Json -> try {
                        json.decodeFromString(decode.deserializer, text!!)
                    } catch (e: IllegalArgumentException) {
                        throw OllieResponseException(op.id, e)
                    }
                }
            }

            if (res.code == 401 && !reauthed && token != null) {
                // The token was refused: drop it, get a fresh one, and try once more.
                reauthed = true
                auth?.invalidate(token)
                if (!sentOnce) continue
            }

            val error = errorOf(op, res, text.orEmpty())
            // A 409 for the same Idempotency-Key still running elsewhere is worth
            // waiting out; any other 409 is a real conflict.
            val retryable = res.code in RETRY_STATUS || (res.code == 409 && error.code == "idempotency-in-progress")
            val wait = error.retryAfterMillis ?: backoff(policy, attempt)
            // Told to wait longer than the policy allows, trying sooner is pointless.
            if (!retryable || !canRetry || attempt >= policy.maxAttempts || wait > policy.maxDelayMillis) throw error
            delay(wait)
            attempt++
        }
    }

    internal fun errorOf(op: OperationMeta, res: Response, text: String): OllieApiException =
        OllieApiException(op.id, res.code, runCatching { json.parseToJsonElement(text) }.getOrNull(), text, retryAfterMillis(res))

    /**
     * Opens an event stream once, after [lastEventId]. Suspends until the server
     * answers, and throws [OllieApiException] when it refuses.
     */
    internal suspend fun openStream(op: OperationMeta, query: List<Pair<String, Any?>>, lastEventId: Long?, options: StreamOptions): Pair<Call, Response> {
        val rb = Request.Builder().url(url(op, emptyMap(), query))
        (headers + options.headers).forEach { (k, v) -> rb.header(k, v) }
        rb.header("Accept", "text/event-stream").header("Cache-Control", "no-store")
        if (lastEventId != null) rb.header("Last-Event-ID", lastEventId.toString())
        val token = auth?.getToken()
        if (token != null) rb.header("Authorization", "Bearer $token")
        val call = streamHttp.newCall(rb.build())
        val res = call.await()
        if (res.isSuccessful) return call to res
        if (res.code == 401 && token != null) auth?.invalidate(token)
        throw errorOf(op, res, call.readText(res))
    }

    /** Every item of a paged list, following the cursor. */
    public fun <T> paginate(
        op: OperationMeta,
        path: Map<String, String>,
        query: List<Pair<String, Any?>>,
        pageSerializer: KSerializer<Page<T>>,
        options: RequestOptions = RequestOptions(),
    ): Flow<T> = flow {
        var cursor: String? = null
        do {
            // The server refuses an offset beside a cursor.
            val place = if (cursor == null) query else query.filter { it.first != "offset" } + ("cursor" to cursor)
            val page = call(op, path, place, null, Decode.Json(pageSerializer), options)
            page.items.forEach { emit(it) }
            cursor = page.nextCursor
        } while (cursor != null)
    }

    private fun retryAfterMillis(res: Response): Long? {
        val h = res.header("Retry-After") ?: return null
        h.toLongOrNull()?.let { return maxOf(0, it * 1000) }
        return runCatching {
            java.time.ZonedDateTime.parse(h, java.time.format.DateTimeFormatter.RFC_1123_DATE_TIME)
                .toInstant().toEpochMilli() - System.currentTimeMillis()
        }.getOrNull()?.coerceAtLeast(0)
    }

    private fun backoff(policy: RetryPolicy, attempt: Int): Long {
        val exp = policy.baseDelayMillis * (1L shl (attempt - 1))
        return minOf(policy.maxDelayMillis, exp / 2 + Random.nextLong(exp / 2 + 1))
    }
}

// OkHttp sends a request again by itself when a connection drops, and on a 408
// or a 503 with Retry-After: 0. A write that must not be repeated says so here.
private class SentOnce(private val body: RequestBody) : RequestBody() {
    override fun contentType(): MediaType? = body.contentType()
    override fun contentLength(): Long = body.contentLength()
    override fun isOneShot(): Boolean = true
    override fun writeTo(sink: BufferedSink): Unit = body.writeTo(sink)
}
