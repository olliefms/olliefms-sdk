package org.olliefms.sdk

import java.io.File
import java.nio.file.Files
import java.time.Instant
import java.util.concurrent.TimeUnit
import kotlin.test.AfterTest
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import org.olliefms.sdk.auth.StaticToken
import org.olliefms.sdk.positions.FilePositionQueue
import org.olliefms.sdk.positions.MemoryPositionQueue
import org.olliefms.sdk.positions.Point
import org.olliefms.sdk.positions.PositionReporter

class PositionReporterTest {
    private lateinit var server: MockWebServer
    private lateinit var dir: File
    private val start = Instant.parse("2026-12-22T00:00:00Z")

    /** What the server has stored, by latitude; it answers with [refuse]'s status when that gives one. */
    private val stored = mutableListOf<Double>()

    @Volatile
    private var refuse: (List<Double>) -> Int? = { null }

    /** The problem's code, and what else its document says given the latitudes sent. */
    @Volatile
    private var problem: (List<Double>) -> String = { """"type":"https://olliefms.org/problems/validation"""" }

    @BeforeTest
    fun start() {
        dir = Files.createTempDirectory("positions").toFile()
        server = MockWebServer()
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val lats = OllieJson.parseToJsonElement(request.body.readUtf8()).jsonObject["positions"]!!.jsonArray
                    .map { it.jsonObject["lat"].toString().toDouble() }
                refuse(lats)?.let { return MockResponse().setResponseCode(it).setBody("{${problem(lats)}}") }
                synchronized(stored) { stored += lats }
                return MockResponse().setBody("""{"accepted":${lats.size},"duplicates":0}""")
            }
        }
        server.start()
    }

    @AfterTest
    fun stop() {
        server.shutdown()
        dir.deleteRecursively()
    }

    private fun client() = OllieClient(server.url("/").toString(), StaticToken("tok"))
    private fun point(n: Int) = Point(recordedAt = start.plusSeconds(10L * n).toString(), lat = n.toDouble(), lng = 1.0)
    private fun lats(range: IntRange) = range.map { it.toDouble() }

    @Test
    fun `sends in batches, oldest first`(): Unit = runBlocking {
        val reporter = PositionReporter(client(), MemoryPositionQueue(), batchSize = 4)
        for (n in 1..10) reporter.record(point(n))
        reporter.flush()
        assertEquals(lats(1..10), stored)
        assertEquals(3, server.requestCount)
        assertEquals(0, reporter.status.value.queued)
    }

    @Test
    fun `keeps points through an outage and a restart`(): Unit = runBlocking {
        refuse = { 503 }
        val before = PositionReporter(client(), FilePositionQueue(dir))
        for (n in 1..5) before.record(point(n))
        assertFailsWith<OllieApiException> { before.flush() }
        assertEquals(5, before.status.value.queued)
        refuse = { null }
        val after = PositionReporter(client(), FilePositionQueue(dir))
        after.record(point(6))
        after.flush()
        assertEquals(lats(1..6), stored)
        assertEquals(0, FilePositionQueue(dir).size())
    }

    @Test
    fun `drops only the point the server refuses, and none for any other refusal`(): Unit = runBlocking {
        refuse = { if (3.0 in it) 400 else null }
        val dropped = mutableListOf<Double>()
        val reporter = PositionReporter(client(), MemoryPositionQueue(), onDropped = { p, _ -> dropped += p.lat })
        for (n in 1..9) reporter.record(point(n))
        reporter.flush()
        assertEquals(listOf(3.0), dropped)
        assertEquals(lats(1..9) - 3.0, stored.sorted())

        refuse = { 422 }
        reporter.record(point(10))
        assertFailsWith<OllieApiException> { reporter.flush() }
        assertEquals(1, reporter.status.value.queued)
        assertEquals(listOf(3.0), dropped)
    }

    @Test
    fun `a run of refused points costs one small request each`(): Unit = runBlocking {
        refuse = { sent -> if (sent.any { it > 5 }) 400 else null }
        problem = { sent -> """"type":"https://olliefms.org/problems/validation","detail":"positions[${sent.indexOfFirst { it > 5 }}].recordedAt: must not be in the future"""" }
        val dropped = mutableListOf<Double>()
        val reporter = PositionReporter(client(), MemoryPositionQueue(), onDropped = { p, _ -> dropped += p.lat })
        for (n in 1..80) reporter.record(point(n))
        reporter.flush()
        assertEquals(lats(6..80), dropped)
        assertEquals(lats(1..5), stored)
        assertTrue(server.requestCount <= 80, "${server.requestCount} requests")
    }

    @Test
    fun `drops a point for a truck the server does not have, and keeps all when a proxy refuses`(): Unit = runBlocking {
        refuse = { if (2.0 in it) 409 else null }
        problem = { """"type":"https://olliefms.org/problems/asset-unavailable"""" }
        val queue = MemoryPositionQueue()
        val reporter = PositionReporter(client(), queue)
        for (n in 1..4) reporter.record(point(n).copy(truckId = "t$n"))
        reporter.flush()
        assertEquals(listOf(1.0, 3.0, 4.0), stored)

        refuse = { 400 }
        problem = { "" }
        reporter.record(point(5))
        assertFailsWith<OllieApiException> { reporter.flush() }
        assertEquals(1, queue.size())
    }

    @Test
    fun `a caller with no truck of its own yet loses none of its own points`(): Unit = runBlocking {
        refuse = { 422 }
        problem = { """"type":"https://olliefms.org/problems/position-subject"""" }
        val queue = MemoryPositionQueue()
        val dropped = mutableListOf<Double>()
        val reporter = PositionReporter(client(), queue, onDropped = { p, _ -> dropped += p.lat })
        for (n in 1..9) reporter.record(point(n).let { if (n == 1) it.copy(truckId = "t") else it })
        assertFailsWith<OllieApiException> { reporter.flush() }
        assertEquals(listOf(1.0), dropped)
        assertEquals(8, queue.size())
        refuse = { null }
        reporter.flush()
        assertEquals(lats(2..9), stored)
    }

    @Test
    fun `a refusal of the request itself drops nothing`(): Unit = runBlocking {
        refuse = { 400 }
        problem = { """"type":"https://olliefms.org/problems/validation","errors":[{"path":"positions","message":"no"}]""" }
        val queue = MemoryPositionQueue()
        val reporter = PositionReporter(client(), queue)
        for (n in 1..3) reporter.record(point(n))
        assertFailsWith<OllieApiException> { reporter.flush() }
        assertEquals(3, queue.size())
    }

    @Test
    fun `run outlasts an answer that is not the server's`(): Unit = runBlocking {
        val served = server.dispatcher
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest) = MockResponse().setBody("<html>Sign in to this network</html>")
        }
        val reporter = PositionReporter(client(), MemoryPositionQueue(), sendEveryMillis = 20)
        reporter.record(point(1))
        val job = launch { reporter.run() }
        withTimeout(5_000) { reporter.status.first { it.lastError is OllieResponseException } }
        server.dispatcher = served
        withTimeout(5_000) { reporter.status.first { it.queued == 0 && it.lastSentAt != null } }
        job.cancelAndJoin()
    }

    @Test
    fun `lines that do not parse hide nothing`(): Unit = runBlocking {
        File(dir, "points-0.jsonl").writeText("garbage\ngarbage\n")
        val queue = FilePositionQueue(dir)
        assertEquals(0, queue.size())
        for (n in 1..3) queue.add(point(n))
        assertEquals(lats(1..1), queue.peek(1).map { it.lat })
        queue.remove(1)
        assertEquals(2, queue.size())
    }

    @Test
    fun `skips points too close together, refuses non-positions, and drops the oldest from a full queue`(): Unit = runBlocking {
        val dropped = mutableListOf<Double>()
        val queue = MemoryPositionQueue()
        val reporter = PositionReporter(client(), queue, maxQueued = 3, onDropped = { p, _ -> dropped += p.lat })
        assertTrue(reporter.record(1.0, 1.0, start))
        assertFalse(reporter.record(1.5, 1.0, start.plusSeconds(2)))
        assertTrue(PositionReporter(client(), MemoryPositionQueue()).run {
            record(1.0, 1.0, start)
            record(1.0, 1.0, start.plusSeconds(2), odometerMiles = 5.0)
        })
        assertFailsWith<IllegalArgumentException> { reporter.record(0.0, 0.0, start) }
        assertFailsWith<IllegalArgumentException> { reporter.record(Double.NaN, 0.0, start) }
        for (n in 2..5) reporter.record(point(n))
        assertEquals(lats(1..2), dropped)
        assertEquals(lats(3..5), queue.peek(9).map { it.lat })
    }

    @Test
    fun `run sends as points gather and survives failures`(): Unit = runBlocking {
        refuse = { 503 }
        val reporter = PositionReporter(client(), MemoryPositionQueue(), sendEveryMillis = 20)
        reporter.record(point(1))
        val job = launch { reporter.run() }
        withTimeout(5_000) { reporter.status.first { it.lastError != null } }
        refuse = { null }
        withTimeout(5_000) { reporter.status.first { it.queued == 0 && it.lastSentAt != null } }
        reporter.record(point(2))
        withTimeout(5_000) { reporter.status.first { it.queued == 1 } }
        withTimeout(5_000) { reporter.status.first { it.queued == 0 } }
        assertEquals(lats(1..2), stored)
        job.cancelAndJoin()
        server.takeRequest(1, TimeUnit.SECONDS)
    }

    @Test
    fun `the file queue survives a torn line, a bad line, and starting new files`(): Unit = runBlocking {
        val queue = FilePositionQueue(dir)
        for (n in 1..3) queue.add(point(n))
        File(dir, "points-0.jsonl").appendText("not json\n")
        FilePositionQueue(dir).add(point(4))
        File(dir, "points-0.jsonl").appendText("{\"recordedAt\":\"20")
        val reopened = FilePositionQueue(dir)
        assertEquals(lats(1..4), reopened.peek(10).map { it.lat })
        reopened.remove(3)
        assertEquals(1, reopened.size())
        reopened.add(point(5))
        assertEquals(lats(4..5), FilePositionQueue(dir).peek(10).map { it.lat })

        // Enough to pass the size at which it starts a new file.
        val many = FilePositionQueue(File(dir, "many"))
        for (n in 1..1_500) many.add(point(n % 90 + 1))
        many.remove(1_490)
        assertEquals(10, many.size())
        assertEquals((1_491..1_500).map { (it % 90 + 1).toDouble() }, many.peek(100).map { it.lat })
        many.remove(10)
        assertEquals(listOf("head", "points-1.jsonl"), File(dir, "many").list()!!.sorted())
        assertEquals(0, FilePositionQueue(File(dir, "many")).size())
        val left = FilePositionQueue(File(dir, "left"), compactAt = 300)
        for (n in 1..9) left.add(point(n))
        left.remove(6)
        assertEquals(listOf("head", "points-1.jsonl"), File(dir, "left").list()!!.sorted())
        left.add(point(10))
        assertEquals(lats(7..10), left.peek(10).map { it.lat })
        assertEquals(lats(7..10), FilePositionQueue(File(dir, "left")).peek(10).map { it.lat })
        many.add(point(7))
        assertEquals(listOf(7.0), FilePositionQueue(File(dir, "many")).peek(5).map { it.lat })
    }
}
