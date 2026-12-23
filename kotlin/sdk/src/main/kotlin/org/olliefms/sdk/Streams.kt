package org.olliefms.sdk

import java.io.IOException
import kotlin.random.Random
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonObject
import org.olliefms.sdk.models.Notification
import org.olliefms.sdk.models.TabletVersions

public enum class StreamStatus { CONNECTING, OPEN, WAITING }

public class StreamOptions(
    /**
     * Resume after this id: the `id` of the last item you handled. Without it
     * the stream starts from now.
     */
    public val lastEventId: Long? = null,
    /** Told when the stream connects, opens, and waits to reconnect, for a "live" indicator. */
    public val onStatus: (status: StreamStatus, error: Throwable?) -> Unit = { _, _ -> },
    /** First wait before reconnecting after a failure, doubled each time. */
    public val reconnectDelayMillis: Long = 1_000,
    /** Longest wait before reconnecting. */
    public val maxReconnectDelayMillis: Long = 30_000,
    /**
     * Reconnect when nothing, not even a heartbeat, has arrived for this long.
     * The server sends one every 25 seconds.
     */
    public val idleTimeoutMillis: Long = 60_000,
    /** Extra headers. */
    public val headers: Map<String, String> = emptyMap(),
)

/** One server-sent event frame. A frame may carry only an id. */
public data class SseFrame(val id: Long?, val event: String?, val data: String?)

/** One event from `client.events.stream()`: an Event without the fields only the list gives. */
public data class StreamEvent(
    val id: Long,
    /** Such as `trip.dispatched` or `load.updated`. */
    val type: String,
    val occurredAt: String,
    val entityKind: String,
    val entityId: String,
    val secondaryKind: String?,
    val secondaryId: String?,
    val actorKind: String,
    /** The program whose token made the change; null for a device, the system and older events. */
    val clientId: String?,
    /** Who acted, by the name that stands now; null for the system, and for others' events when the caller is a driver or a tablet. */
    val actorName: String?,
    /** The program's name now, safe to show as it is; null when it has none or [actorName] is withheld. */
    val clientName: String?,
    /** What changed, cut down to the fields this caller sees on the record itself. */
    val payload: JsonObject,
) {
    @Serializable
    private data class Data(
        val occurredAt: String,
        val entityKind: String,
        val entityId: String,
        val secondaryKind: String? = null,
        val secondaryId: String? = null,
        val actorKind: String,
        val clientId: String? = null,
        val actorName: String? = null,
        val clientName: String? = null,
        val payload: JsonObject,
    )

    internal companion object {
        fun fromFrame(id: Long, frame: SseFrame): StreamEvent {
            val d = OllieJson.decodeFromString(Data.serializer(), frame.data!!)
            return StreamEvent(
                id, frame.event.orEmpty(), d.occurredAt, d.entityKind, d.entityId, d.secondaryKind, d.secondaryId, d.actorKind,
                d.clientId, d.actorName, d.clientName, d.payload,
            )
        }
    }
}

/** One notification from `client.notifications.stream()`. */
public data class NotificationEvent(val id: Long, val notification: Notification) {
    internal companion object {
        fun fromFrame(id: Long, frame: SseFrame): NotificationEvent =
            NotificationEvent(id, OllieJson.decodeFromString(Notification.serializer(), frame.data!!))
    }
}

/** One item from `client.me.changesStream()`. Its ids say nothing: reconnecting sends every version again. */
internal fun versionsFromFrame(@Suppress("UNUSED_PARAMETER") id: Long, frame: SseFrame): TabletVersions =
    OllieJson.decodeFromString(TabletVersions.serializer(), frame.data!!)

/** Collects the lines of one frame, by the rules of the HTML standard. */
internal class SseFrames {
    private var id: Long? = null
    private var event: String? = null
    private val data = mutableListOf<String>()

    /** Takes a line; returns the frame it completes, if any. */
    fun line(line: String): SseFrame? {
        if (line.isEmpty()) {
            val frame = SseFrame(id, event, if (data.isEmpty()) null else data.joinToString("\n"))
            id = null
            event = null
            data.clear()
            return frame.takeIf { it.id != null || it.event != null || it.data != null }
        }
        // A line that starts with a colon is a comment: the heartbeat.
        val colon = line.indexOf(':')
        val name = if (colon < 0) line else line.substring(0, colon)
        val value = if (colon < 0) "" else line.substring(colon + 1).removePrefix(" ")
        when (name) {
            "data" -> data += value
            "event" -> event = value
            "id" -> id = value.toLongOrNull() ?: id
        }
        return null
    }
}

private fun mayPass(status: Int?) = status == null || status >= 500 || status == 429 || status == 408

// Any answer that more of the same request cannot change: a lost scope, a bad filter.
private fun isFinal(e: Exception) = when (e) {
    is OllieApiException -> !mayPass(e.status)
    is OllieAuthException -> e.signedOut || !mayPass(e.status)
    is IOException, is OllieNetworkException, is OllieTimeoutException -> false
    else -> true
}

// Sends its whole state each time it opens, and its ids are times: neither an
// item nor an id says how the connection did.
private val SENDS_ALL = setOf("me.changesStream")

// The server ends a replay after a page of 500 rows, and the ids move that far. A
// server before olliefms-server's next release says only the last id the caller
// may see, which can fall short; live events seldom come this fast.
private const val REPLAY_PAGE = 100

/**
 * Opens a stream, emits its items, and opens it again after the last id it saw
 * whenever it ends: the server ends one at the credential's expiry, after a long
 * replay, and when it restarts. Nothing is missed or repeated. Throws only for
 * an answer that reconnecting cannot change.
 */
internal fun <T> Transport.stream(
    op: OperationMeta,
    query: List<Pair<String, Any?>>,
    options: StreamOptions,
    decode: (Long, SseFrame) -> T,
): Flow<T> = flow {
    var lastId = options.lastEventId
    var failures = 0
    var refused = false
    while (true) {
        val startId = lastId
        val startedAt = System.nanoTime()
        var received = false
        var failure: Exception? = null
        options.onStatus(StreamStatus.CONNECTING, null)
        try {
            val (call, res) = idle(op, options) { openStream(op, query, lastId, options) }
            try {
                options.onStatus(StreamStatus.OPEN, null)
                val source = res.body!!.source()
                val frames = SseFrames()
                while (true) {
                    val line = idle(op, options) { blocking({ call.cancel() }) { source.readUtf8Line() } } ?: break
                    refused = false
                    val frame = frames.line(line) ?: continue
                    val id = frame.id ?: continue
                    lastId = id
                    if (frame.data != null) {
                        val item = try {
                            decode(id, frame)
                        } catch (e: IllegalArgumentException) {
                            throw OllieResponseException(op.id, e)
                        }
                        received = true
                        emitting { emit(item) }
                    }
                }
            } finally {
                call.cancel()
                res.closeQuietly()
            }
        } catch (e: CollectorException) {
            throw e.cause!!
        } catch (e: kotlinx.coroutines.CancellationException) {
            throw e
        } catch (e: Exception) {
            if (e is OllieApiException && e.status == 401 && !refused) refused = true else if (isFinal(e)) throw e
            failure = e
        }
        // A connection that got somewhere, or held for a while, starts the count
        // again; ended by the server, it is reopened at once. The id a new stream
        // starts from is not progress. Nor is an item before an early end, unless
        // a page of a replay went by: past its limit the server ends the caller's
        // oldest stream, and busy ones that reopened at once would go on ending
        // each other. Otherwise wait, longer each time, and never all clients at
        // once.
        val held = (System.nanoTime() - startedAt) / 1_000_000 >= 10_000
        val from = startId
        val to = lastId
        val moved = if (from != null && to != null) to - from else 0
        val progress = if (failure != null) received || moved > 0 else moved >= REPLAY_PAGE
        if ((progress && op.id !in SENDS_ALL) || held) failures = 0
        val backoff = minOf(options.maxReconnectDelayMillis, options.reconnectDelayMillis shl minOf(failures, 20))
        val asked = (failure as? OllieApiException)?.retryAfterMillis ?: 0
        val wait = if (failures == 0 && failure == null) 0 else backoff / 2 + Random.nextLong(backoff / 2 + 1)
        failures++
        options.onStatus(StreamStatus.WAITING, failure)
        delay(maxOf(asked, wait))
    }
}

// What the collector throws is the collector's: never a reason to reconnect.
private class CollectorException(cause: Throwable) : Exception(cause)

private inline fun emitting(emit: () -> Unit) {
    try {
        emit()
    } catch (e: Throwable) {
        throw CollectorException(e)
    }
}

private suspend fun <T> idle(op: OperationMeta, options: StreamOptions, step: suspend () -> T): T =
    try {
        withTimeout(options.idleTimeoutMillis) { step() }
    } catch (e: TimeoutCancellationException) {
        throw OllieTimeoutException(op.id, options.idleTimeoutMillis)
    }
