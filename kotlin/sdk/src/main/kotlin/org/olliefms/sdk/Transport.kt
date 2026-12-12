package org.olliefms.sdk

import java.io.IOException
import java.io.InterruptedIOException
import java.util.UUID
import java.util.concurrent.TimeUnit
import kotlin.coroutines.resumeWithException
import kotlin.random.Random
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.serialization.KSerializer
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.serializer
import okhttp3.Call
import okhttp3.Callback
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.MultipartBody
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import org.olliefms.sdk.auth.TokenProvider

private val JSON_MEDIA = "application/json".toMediaType()
private val RETRY_STATUS = setOf(429, 502, 503, 504)

/** Sends a call and suspends until it answers; cancelling the coroutine cancels the call. */
internal suspend fun Call.await(): Response = suspendCancellableCoroutine { cont ->
    cont.invokeOnCancellation { cancel() }
    enqueue(object : Callback {
        override fun onResponse(call: Call, response: Response) {
            cont.resume(response) { _, _, _ -> response.close() }
        }

        override fun onFailure(call: Call, e: IOException) {
            cont.resumeWithException(e)
        }
    })
}

/** The low-level client: builds, signs, sends and retries one server operation. */
public class Transport internal constructor(
    baseUrl: String,
    private val auth: TokenProvider?,
    @PublishedApi internal val http: OkHttpClient,
    private val timeoutMillis: Long,
    private val retry: RetryPolicy,
    private val headers: Map<String, String>,
) {
    private val base: HttpUrl = baseUrl.trimEnd('/').toHttpUrl()

    @PublishedApi
    internal val json: kotlinx.serialization.json.Json = OllieJson

    /** Encodes a request body with the SDK's JSON settings. */
    public inline fun <reified T> encode(value: T): JsonElement = json.encodeToJsonElement(serializer<T>(), value)

    /** The URL of an operation, with its path parameters filled in. */
    public fun url(op: OperationMeta, path: Map<String, String>, query: List<Pair<String, Any?>>): HttpUrl {
        val b = base.newBuilder()
        for (segment in op.path.trim('/').split('/')) {
            val name = Regex("^\\{(\\w+)}$").find(segment)?.groupValues?.get(1)
            if (name != null) {
                b.addPathSegment(path[name] ?: throw IllegalArgumentException("${op.id}: missing path parameter $name"))
            } else {
                b.addPathSegment(segment)
            }
        }
        for ((key, value) in query) {
            when (value) {
                null -> {}
                is Iterable<*> -> value.forEach { if (it != null) b.addQueryParameter(key, it.toString()) }
                else -> b.addQueryParameter(key, value.toString())
            }
        }
        return b.build()
    }

    private fun bodyOf(body: Any?): RequestBody? = when (body) {
        null -> null
        is JsonElement -> json.encodeToString(JsonElement.serializer(), body).toRequestBody(JSON_MEDIA)
        is DocumentUpload -> MultipartBody.Builder().setType(MultipartBody.FORM).apply {
            addFormDataPart(
                "metadata",
                null,
                json.encodeToString(JsonObject.serializer(), body.metadata).toRequestBody(JSON_MEDIA),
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
        val url = url(op, path, query)
        val policy = options.retry ?: retry
        val idempotencyKey = if (op.idempotent && op.method != "GET") options.idempotencyKey ?: UUID.randomUUID().toString() else null
        val canRetry = op.method == "GET" || idempotencyKey != null || op.retrySafe
        val timeout = options.timeoutMillis ?: timeoutMillis
        var reauthed = false
        var attempt = 1
        while (true) {
            val rb = Request.Builder().url(url).header("Accept", "application/json, application/problem+json")
            (headers + options.headers).forEach { (k, v) -> rb.header(k, v) }
            if (idempotencyKey != null) rb.header("Idempotency-Key", idempotencyKey)
            if (!op.public && auth != null) rb.header("Authorization", "Bearer ${auth.getToken()}")
            val requestBody = bodyOf(body)
            rb.method(op.method, requestBody ?: if (op.method in setOf("POST", "PUT", "PATCH")) ByteArray(0).toRequestBody() else null)

            val call = http.newCall(rb.build())
            call.timeout().timeout(timeout, TimeUnit.MILLISECONDS)
            val res = try {
                call.await()
            } catch (e: IOException) {
                val failure = if (e is InterruptedIOException) OllieTimeoutException(op.id, timeout) else OllieNetworkException(op.id, e)
                if (canRetry && attempt < policy.maxAttempts) {
                    delay(backoff(policy, attempt))
                    attempt++
                    continue
                }
                throw failure
            }

            if (res.code == 401 && !reauthed && !op.public && auth != null) {
                // The token was refused: drop it, get a fresh one, and try once more.
                res.close()
                reauthed = true
                auth.invalidate()
                continue
            }

            val text = if (!res.isSuccessful) res.body?.string().orEmpty() else null
            val retryable = res.code in RETRY_STATUS ||
                (res.code == 409 && idempotencyKey != null && problemType(text)?.endsWith("/idempotency-in-progress") == true)
            if (retryable && canRetry && attempt < policy.maxAttempts) {
                val wait = minOf(policy.maxDelayMillis, retryAfterMillis(res) ?: backoff(policy, attempt))
                res.close()
                delay(wait)
                attempt++
                continue
            }
            if (text != null) {
                res.close()
                val parsed = runCatching { json.parseToJsonElement(text) }.getOrNull()
                throw OllieApiException(op.id, res.code, parsed, text)
            }
            @Suppress("UNCHECKED_CAST")
            return when (decode) {
                is Decode.Binary -> res.body as T
                is Decode.Empty -> res.use { Unit as T }
                is Decode.Json -> res.use { json.decodeFromString(decode.deserializer, it.body!!.string()) }
            }
        }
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
            val page = call(op, path, query + ("cursor" to cursor), null, Decode.Json(pageSerializer), options)
            page.items.forEach { emit(it) }
            cursor = page.nextCursor
        } while (cursor != null)
    }

    private fun problemType(text: String?): String? = text?.let {
        runCatching { (json.parseToJsonElement(it) as? JsonObject)?.get("type")?.jsonPrimitive?.contentOrNull }.getOrNull()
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
