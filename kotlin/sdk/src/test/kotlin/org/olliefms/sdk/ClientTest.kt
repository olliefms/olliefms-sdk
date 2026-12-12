package org.olliefms.sdk

import java.time.Instant
import java.util.concurrent.TimeUnit
import kotlin.test.AfterTest
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import org.olliefms.sdk.auth.DeviceCredential
import org.olliefms.sdk.auth.TokenProvider
import org.olliefms.sdk.models.DevicesUnlockRequest
import org.olliefms.sdk.models.PositionBatch
import org.olliefms.sdk.models.PositionBatchPositionsItem
import org.olliefms.sdk.models.TripPatch

class ClientTest {
    private lateinit var server: MockWebServer
    private val fast = RetryPolicy(maxAttempts = 3, baseDelayMillis = 1, maxDelayMillis = 5)

    @BeforeTest
    fun start() {
        server = MockWebServer()
        server.start()
    }

    @AfterTest
    fun stop() {
        server.shutdown()
    }

    private fun json(body: String, code: Int = 200) =
        MockResponse().setResponseCode(code).setHeader("Content-Type", "application/json").setBody(body)

    private fun problem(code: Int, slug: String) = MockResponse().setResponseCode(code)
        .setHeader("Content-Type", "application/problem+json")
        .setBody("""{"type":"https://olliefms.org/problems/$slug","title":"$slug","status":$code,"detail":"no"}""")

    private fun client(auth: TokenProvider? = null, retry: RetryPolicy = fast) =
        OllieClient(server.url("/").toString(), auth ?: org.olliefms.sdk.auth.StaticToken("tok"), retry = retry)

    private fun take(): RecordedRequest = server.takeRequest(1, TimeUnit.SECONDS)!!

    @Test
    fun `builds the URL, signs, and decodes`() = runTest {
        server.enqueue(json("""{"accepted":2,"duplicates":0,"somethingNew":true}"""))
        val point = PositionBatchPositionsItem(recordedAt = "2026-12-12T00:00:00Z", lat = 41.0, lng = -87.0)
        val res = client().positions.send(PositionBatch(listOf(point, point)))
        assertEquals(2, res.accepted)
        val req = take()
        assertEquals("POST", req.method)
        assertEquals("/v1/positions", req.path)
        assertEquals("Bearer tok", req.getHeader("Authorization"))
        val sent = OllieJson.parseToJsonElement(req.body.readUtf8()) as JsonObject
        // Optional fields left null are not sent.
        assertEquals(setOf("recordedAt", "lat", "lng"), (sent["positions"] as kotlinx.serialization.json.JsonArray)[0].let { (it as JsonObject).keys })
    }

    @Test
    fun `query parameters skip nulls and path parameters are encoded`() = runTest {
        server.enqueue(json("""{"items":[],"nextCursor":null}"""))
        client().transport.call(
            Operations.loadsList,
            emptyMap(),
            listOf("status" to "open", "q" to null, "limit" to 10),
            null,
            Decode.Json(JsonObject.serializer()),
        )
        assertEquals("/v1/loads?status=open&limit=10", take().path)

        server.enqueue(MockResponse().setResponseCode(204))
        client().loads.delete("a/b c")
        assertEquals("/v1/loads/a%2Fb%20c", take().path)
    }

    @Test
    fun `patch bodies send only the fields named, and null clears`() = runTest {
        server.enqueue(json("{}"))
        client().transport.call(
            Operations.tripsUpdate,
            mapOf("id" to "t1"),
            emptyList(),
            client().transport.encode(TripPatch(truckId = Opt.Value("tr1"), notes = Opt.Value(null))),
            Decode.Json(JsonObject.serializer()),
        )
        val req = take()
        assertEquals("PATCH", req.method)
        assertEquals("""{"truckId":"tr1","notes":null}""", req.body.readUtf8())
    }

    @Test
    fun `listAll follows the cursor`() = runTest {
        server.enqueue(json("""{"items":[{"n":1},{"n":2}],"nextCursor":"c1"}"""))
        server.enqueue(json("""{"items":[{"n":3}],"nextCursor":null}"""))
        val items = client().transport.paginate(
            Operations.loadsList,
            emptyMap(),
            listOf("status" to "open"),
            kotlinx.serialization.serializer<Page<JsonObject>>(),
        ).toList()
        assertEquals(listOf("1", "2", "3"), items.map { it["n"]!!.jsonPrimitive.content })
        take()
        assertEquals("/v1/loads?status=open&cursor=c1", take().path)
    }

    @Test
    fun `a write gets one idempotency key, reused on retry`() = runTest {
        server.enqueue(problem(503, "unavailable"))
        server.enqueue(MockResponse().setResponseCode(204))
        client().loads.delete("l1")
        val first = take().getHeader("Idempotency-Key")
        val second = take().getHeader("Idempotency-Key")
        assertTrue(first!!.length == 36)
        assertEquals(first, second)
    }

    @Test
    fun `the caller's key is used`() = runTest {
        server.enqueue(MockResponse().setResponseCode(204))
        client().loads.delete("l1", RequestOptions(idempotencyKey = "mine"))
        assertEquals("mine", take().getHeader("Idempotency-Key"))
    }

    @Test
    fun `a write without a key is not retried`() = runTest {
        server.enqueue(problem(503, "unavailable"))
        assertFailsWith<OllieApiException> { client().documents.archive("d1") }
        assertEquals(1, server.requestCount)
    }

    @Test
    fun `a conflict that is not in progress is not retried`() = runTest {
        server.enqueue(problem(409, "invalid-transition"))
        val e = assertFailsWith<OllieApiException> { client().loads.delete("l1") }
        assertEquals("invalid-transition", e.code)
        assertEquals(409, e.status)
        assertEquals("no", e.detail)
        assertEquals(1, server.requestCount)
    }

    @Test
    fun `refreshes the token once on 401`() = runTest {
        var n = 0
        var invalidated = 0
        val auth = object : TokenProvider {
            override suspend fun getToken() = "tok${++n}"
            override fun invalidate() {
                invalidated++
            }
        }
        server.enqueue(problem(401, "invalid_token"))
        server.enqueue(MockResponse().setResponseCode(204))
        client(auth).loads.delete("l1")
        assertEquals(listOf("Bearer tok1", "Bearer tok2"), listOf(take(), take()).map { it.getHeader("Authorization") })
        assertEquals(1, invalidated)
    }

    @Test
    fun `public operations send no credential`() = runTest {
        server.enqueue(json("""{"token":"olldv_x","expiresAt":"2030-01-01T00:00:00Z"}"""))
        val res = client().devices.unlock("d1", DevicesUnlockRequest(secret = "s"))
        assertEquals("olldv_x", res.token)
        assertNull(take().getHeader("Authorization"))
    }

    @Test
    fun `uploads a document as multipart`() = runTest {
        server.enqueue(json("{}", 201))
        client().transport.call(
            Operations.documentsCreate,
            emptyMap(),
            emptyList(),
            DocumentUpload(buildJsonObject { put("type", "pod") }, listOf(UploadPage(byteArrayOf(1, 2, 3)))),
            Decode.Json(JsonObject.serializer()),
        )
        val req = take()
        assertTrue(req.getHeader("Content-Type")!!.startsWith("multipart/form-data"))
        val body = req.body.readUtf8()
        assertTrue(body.contains("name=\"metadata\""))
        assertTrue(body.contains("{\"type\":\"pod\"}"))
        assertTrue(body.contains("name=\"page\"; filename=\"page-1\""))
    }

    @Test
    fun `device credential unlocks once and caches the bearer`() = runTest {
        server.enqueue(json("""{"token":"olldv_abc","expiresAt":"${Instant.now().plusSeconds(3600)}"}"""))
        val auth = DeviceCredential(server.url("/").toString(), "d1", "s3cret")
        assertEquals("olldv_abc", auth.getToken())
        assertEquals("olldv_abc", auth.getToken())
        val req = take()
        assertEquals("/v1/devices/d1/unlock", req.path)
        assertEquals("""{"secret":"s3cret"}""", req.body.readUtf8())
        assertEquals(1, server.requestCount)
    }
}
