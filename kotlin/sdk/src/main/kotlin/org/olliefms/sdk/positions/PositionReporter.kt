package org.olliefms.sdk.positions

import java.io.IOException
import java.time.Instant
import kotlin.random.Random
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withTimeoutOrNull
import org.olliefms.sdk.OllieApiException
import org.olliefms.sdk.OllieApi
import org.olliefms.sdk.OllieException
import org.olliefms.sdk.RequestOptions
import org.olliefms.sdk.RetryPolicy
import org.olliefms.sdk.models.PositionBatch

/** What a [PositionReporter] is doing, for the tablet's status line. */
public data class ReporterStatus(
    /** Points waiting to be sent. */
    val queued: Int = 0,
    /** When the server last took a batch. */
    val lastSentAt: Instant? = null,
    /** Why the last attempt failed; null after a success. */
    val lastError: OllieException? = null,
)

/**
 * Reports a truck's positions: the app gives it points from its own location
 * service, and it keeps them in a [queue] until the server has them, through
 * restarts and long stretches with no signal. Sending a point twice is
 * harmless: the server ignores one it already has.
 *
 * ```
 * val reporter = PositionReporter(client, FilePositionQueue(File(filesDir, "positions")))
 * serviceScope.launch { reporter.run() }
 * // In the location callback:
 * reporter.record(location.latitude, location.longitude, Instant.ofEpochMilli(location.time))
 * ```
 */
public class PositionReporter(
    private val client: OllieApi,
    private val queue: PositionQueue,
    /** How often to send what has gathered. */
    private val sendEveryMillis: Long = 30_000,
    /** Points in one request, at most 1000. */
    private val batchSize: Int = 500,
    /** Skip a point this soon after the last one recorded: the server would drop it (POSITION_MIN_INTERVAL_SECONDS). */
    private val minIntervalMillis: Long = 5_000,
    /** Points to keep when nothing can be sent; past it, the oldest go. At one every 10 seconds, 200,000 is 23 days. */
    private val maxQueued: Int = 200_000,
    /** Longest wait between attempts while the server cannot be reached. */
    private val maxBackoffMillis: Long = 300_000,
    /** Told of a point the server will never take (its clock was wrong, say) or that fell off a full queue. */
    private val onDropped: (point: Point, reason: OllieException?) -> Unit = { _, _ -> },
) {
    init {
        require(batchSize in 1..1000) { "batchSize must be 1 to 1000" }
    }

    private val sending = Mutex()
    private val recording = Mutex()
    private val wake = Channel<Unit>(Channel.CONFLATED)
    private var lastRecorded: Instant? = null
    private val state = MutableStateFlow(ReporterStatus())

    public val status: StateFlow<ReporterStatus> = state.asStateFlow()

    /**
     * Keeps a point to send. Returns false for one skipped as too soon after the
     * last. Throws IllegalArgumentException for one no server would take.
     */
    public suspend fun record(point: Point): Boolean {
        require(point.lat in -90.0..90.0 && point.lng in -180.0..180.0) { "Not a position: ${point.lat}, ${point.lng}" }
        require(point.lat != 0.0 || point.lng != 0.0) { "0, 0 is what a receiver with no fix reports" }
        val at = java.time.OffsetDateTime.parse(point.recordedAt).toInstant()
        return recording.withLock {
            val since = lastRecorded?.let { at.toEpochMilli() - it.toEpochMilli() }
            if (since != null && since in 0 until minIntervalMillis) return@withLock false
            queue.add(point)
            lastRecorded = at
            val size = queue.size()
            state.update { it.copy(queued = size) }
            if (size > maxQueued || size >= batchSize) wake.trySend(Unit)
            if (size > maxQueued) trim()
            true
        }
    }

    /** [record] for a location fix; values out of the server's range are left out. */
    public suspend fun record(
        lat: Double,
        lng: Double,
        recordedAt: Instant = Instant.now(),
        accuracyMeters: Double? = null,
        headingDegrees: Double? = null,
        speedMph: Double? = null,
        odometerMiles: Double? = null,
    ): Boolean = record(
        Point(
            // Whole milliseconds, which every ISO reader takes.
            recordedAt = Instant.ofEpochMilli(recordedAt.toEpochMilli()).toString(),
            lat = lat,
            lng = lng,
            accuracyMeters = accuracyMeters?.takeIf { it in 0.0..100_000.0 },
            headingDegrees = headingDegrees?.takeIf { it.isFinite() }?.let { ((it % 360) + 360) % 360 },
            speedMph = speedMph?.takeIf { it in 0.0..200.0 },
            odometerMiles = odometerMiles?.takeIf { it in 0.0..99_999_999.0 },
        ),
    )

    // Never while a batch is out: the points sent are removed by their count.
    private suspend fun trim() {
        if (!sending.tryLock()) return
        try {
            val over = queue.size() - maxQueued
            if (over <= 0) return
            val oldest = queue.peek(over)
            queue.remove(oldest.size)
            oldest.forEach { onDropped(it, null) }
            val size = queue.size()
            state.update { it.copy(queued = size) }
        } finally {
            sending.unlock()
        }
    }

    /**
     * Sends every queued point now. Throws what stopped it; the points stay
     * queued. [run] does this on its own, so call it only to send at once, such
     * as when the tablet is shutting down.
     */
    public suspend fun flush(): Unit = sending.withLock {
        try {
            var limit = batchSize
            while (true) {
                val batch = queue.peek(limit)
                if (batch.isEmpty()) break
                try {
                    client.positions.send(PositionBatch(batch), RequestOptions(retry = RetryPolicy.NONE))
                } catch (e: OllieApiException) {
                    // Too big, or one point in it is refused: halve until it is
                    // alone. Any other refusal (a lost scope, a revoked device)
                    // says nothing about the points, so they are kept.
                    if ((e.status != 400 && e.status != 413) || (e.status == 413 && batch.size == 1)) throw e
                    if (batch.size > 1) {
                        limit = (batch.size + 1) / 2
                        continue
                    }
                    onDropped(batch.single(), e)
                    queue.remove(1)
                    limit = batchSize
                    continue
                }
                queue.remove(batch.size)
                val left = queue.size()
                state.update { it.copy(queued = left, lastSentAt = Instant.now(), lastError = null) }
                if (limit < batchSize) limit = minOf(batchSize, limit * 2)
            }
            val left = queue.size()
            state.update { it.copy(queued = left, lastError = null) }
        } catch (e: OllieException) {
            val left = queue.size()
            state.update { it.copy(queued = left, lastError = e) }
            throw e
        } catch (e: IOException) {
            // The transport's own failures are OllieExceptions: this is the queue's.
            val failure = OllieException("The position queue cannot be read or written", e)
            state.update { it.copy(lastError = failure) }
            throw failure
        }
    }

    /** Sends points as they gather, until cancelled. Failures are waited out, longer each time, and shown in [status]. */
    public suspend fun run() {
        var failures = 0
        while (true) {
            try {
                flush()
                failures = 0
                // A full batch need not wait for the clock.
                withTimeoutOrNull(sendEveryMillis) { wake.receive() }
            } catch (e: OllieException) {
                val backoff = minOf(maxBackoffMillis, sendEveryMillis shl minOf(failures++, 10))
                val asked = (e as? OllieApiException)?.retryAfterMillis ?: 0
                delay(maxOf(asked, backoff / 2 + Random.nextLong(backoff / 2 + 1)))
            }
        }
    }
}
