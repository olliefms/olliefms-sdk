package org.olliefms.sdk

import java.util.concurrent.TimeUnit
import kotlin.test.AfterTest
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.onEach
import kotlinx.coroutines.flow.take
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.SocketPolicy
import org.olliefms.sdk.auth.TokenProvider

class StreamsTest {
    private lateinit var server: MockWebServer
    private val quick = StreamOptions(reconnectDelayMillis = 1, maxReconnectDelayMillis = 2)

    @BeforeTest
    fun start() {
        server = MockWebServer()
        server.start()
    }

    @AfterTest
    fun stop() {
        server.shutdown()
    }

    private fun client(auth: TokenProvider = org.olliefms.sdk.auth.StaticToken("tok")) = OllieClient(server.url("/").toString(), auth)

    // open: the body is never finished, as on a live stream.
    private fun sse(body: String, open: Boolean = false) = MockResponse().setHeader("Content-Type", "text/event-stream").setBody(body).apply {
        if (open) {
            removeHeader("Content-Length")
            setSocketPolicy(SocketPolicy.KEEP_OPEN)
            setHeader("Content-Length", body.length + 1000)
        }
    }

    private fun problem(code: Int, slug: String) =
        MockResponse().setResponseCode(code).setBody("""{"type":"https://olliefms.org/problems/$slug","status":$code}""")

    private fun event(id: Int) =
        "id: $id\nevent: load.updated\ndata: {\"entityKind\":\"load\",\"entityId\":\"l$id\",\"secondaryKind\":null,\"actorKind\":\"user\",\"clientId\":\"web\",\"actorName\":\"Ann\",\"clientName\":\"Office\",\"occurredAt\":\"2026-12-22T00:00:00Z\",\"payload\":{}}\n\n"

    @Test
    fun `yields events and resumes after the last id`(): Unit = runBlocking {
        server.enqueue(sse("id: 4\n\n: keepalive\n\n" + event(5)))
        server.enqueue(sse(event(6) + event(7), open = true))
        val got = withTimeout(5_000) { client().events.stream(entityKind = "load", options = quick).take(3).toList() }
        assertEquals(listOf(5L, 6L, 7L), got.map { it.id })
        assertEquals("load.updated" to "l5", got[0].type to got[0].entityId)
        assertEquals(listOf("web", "Ann", "Office"), got[0].run { listOf(clientId, actorName, clientName) })
        val first = server.takeRequest()
        assertEquals("/v1/events/stream?entityKind=load", first.path)
        assertNull(first.getHeader("Last-Event-ID"))
        assertEquals("5", server.takeRequest().getHeader("Last-Event-ID"))
    }

    @Test
    fun `waits before reopening a change stream that ended early though it sent its versions`(): Unit = runBlocking {
        val opening = "id: 0\n\nid: 1782000000000\nevent: versions\ndata: " +
            """{"trip":"a","tips":null,"choices":"b","crew":"c","equipment":"d","brand":"e"}""" + "\n\n"
        repeat(2) { server.enqueue(sse(opening)) }
        server.enqueue(sse(opening, open = true))
        val waits = mutableListOf<Long>()
        var since = 0L
        val options = StreamOptions(
            reconnectDelayMillis = 200,
            onStatus = { status, _ ->
                if (status == StreamStatus.WAITING) since = System.nanoTime()
                if (status == StreamStatus.CONNECTING && since != 0L) waits += (System.nanoTime() - since) / 1_000_000
            },
        )
        val got = withTimeout(5_000) { client().me.changesStream(options).take(3).toList() }
        assertEquals(listOf("a", "a", "a"), got.map { it.trip })
        assertNull(got[0].tips)
        // At once the first time, then at least half of twice the delay.
        assertEquals(2, waits.size)
        assertTrue(waits[1] >= 190 && waits[0] < waits[1], "$waits")
    }

    // The waits between the four connections a stream needs for four events, their ids this far apart.
    private fun waitsBetween(step: Int): List<Long> = runBlocking {
        server.enqueue(sse("id: 1\n\n" + event(1 + step)))
        for (n in 2..3) server.enqueue(sse(event(1 + n * step)))
        server.enqueue(sse(event(1 + 4 * step), open = true))
        val waits = mutableListOf<Long>()
        var since = 0L
        val options = StreamOptions(
            reconnectDelayMillis = 1_000,
            onStatus = { status, _ ->
                if (status == StreamStatus.WAITING) since = System.nanoTime()
                if (status == StreamStatus.CONNECTING && since != 0L) waits += (System.nanoTime() - since) / 1_000_000
            },
        )
        val got = withTimeout(20_000) { client().events.stream(options = options).take(4).toList() }
        assertEquals((1..4).map { 1L + it * step }, got.map { it.id })
        waits
    }

    @Test
    fun `waits before reopening a stream that ended early though items came`() {
        val waits = waitsBetween(1)
        // At once the first time, then at least half of twice the delay, and of four times.
        assertTrue(waits.size == 3 && waits[1] >= 990 && waits[2] >= 1_990, "$waits")
    }

    @Test
    fun `reopens at once after a page of a replay`() {
        // The caller may not see the last rows of the page.
        val waits = waitsBetween(430)
        assertTrue(waits.size == 3 && waits.all { it < 900 }, "$waits")
    }

    @Test
    fun `a refused token is replaced once`(): Unit = runBlocking {
        var n = 0
        val refusals = mutableListOf<String>()
        val auth = object : TokenProvider {
            override suspend fun getToken() = "t${++n}"
            override fun invalidate(refused: String) {
                refusals += refused
            }
        }
        repeat(2) { server.enqueue(problem(401, "invalid_token")) }
        val e = assertFailsWith<OllieApiException> { client(auth).notifications.stream(quick).first() }
        assertEquals(401, e.status)
        assertEquals(listOf("t1", "t2"), refusals)
    }

    @Test
    fun `outlasts what passes and throws what does not`(): Unit = runBlocking {
        server.enqueue(MockResponse().setSocketPolicy(SocketPolicy.DISCONNECT_AT_START))
        server.enqueue(problem(503, "unavailable"))
        server.enqueue(problem(429, "too-many-streams"))
        server.enqueue(problem(403, "insufficient_scope"))
        val e = assertFailsWith<OllieApiException> { withTimeout(5_000) { client().events.stream(options = quick).first() } }
        assertEquals("insufficient_scope", e.code)
    }

    @Test
    fun `reconnects when nothing arrives`(): Unit = runBlocking {
        server.enqueue(sse(event(1), open = true))
        server.enqueue(sse(event(2), open = true))
        val options = StreamOptions(reconnectDelayMillis = 1, maxReconnectDelayMillis = 2, idleTimeoutMillis = 1_000)
        // A slow collector is not an idle server.
        val got = withTimeout(15_000) { client().events.stream(options = options).onEach { delay(1_200) }.take(2).toList() }
        assertEquals(listOf(1L, 2L), got.map { it.id })
    }

    @Test
    fun `what the collector throws comes back and cancelling stops a silent stream`(): Unit = runBlocking {
        server.enqueue(sse(event(1), open = true))
        assertFailsWith<java.io.IOException> { client().events.stream(options = quick).collect { throw java.io.IOException("mine") } }
        assertEquals(1, server.requestCount)
        server.enqueue(sse("", open = true))
        val job = launch { client().events.stream(options = quick).collect {} }
        server.takeRequest(1, TimeUnit.SECONDS)
        server.takeRequest(1, TimeUnit.SECONDS)
        withTimeout(1_000) { job.cancelAndJoin() }
    }
}
