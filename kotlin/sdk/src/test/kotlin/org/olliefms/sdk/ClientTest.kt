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
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.RequestBody
import okio.BufferedSink
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import okhttp3.mockwebserver.SocketPolicy
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.RequestBody.Companion.toRequestBody
import org.olliefms.sdk.auth.AuthServer
import org.olliefms.sdk.auth.ClientCredentials
import org.olliefms.sdk.auth.RefreshingToken
import org.olliefms.sdk.auth.TokenSet
import org.olliefms.sdk.auth.TokenStore
import org.olliefms.sdk.auth.DeviceCredential
import org.olliefms.sdk.auth.TokenProvider
import org.olliefms.sdk.models.BankLinePatch
import org.olliefms.sdk.models.DevicesUnlockRequest
import okhttp3.OkHttpClient
import kotlinx.coroutines.CoroutineExceptionHandler
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.olliefms.sdk.models.DocumentCreate
import org.olliefms.sdk.models.InstanceOwnerInvitation
import org.olliefms.sdk.models.PayRatesPatch
import org.olliefms.sdk.models.PositionBatch
import org.olliefms.sdk.models.PositionBatchPositionsItem
import org.olliefms.sdk.models.ExpenseCreate
import org.olliefms.sdk.models.TripPatch
import org.olliefms.sdk.models.TripPayCorrection
import org.olliefms.sdk.models.TripPayRead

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
    fun `builds the URL signs and decodes`() = runTest {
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

        server.enqueue(json("""{"items":[],"nextCursor":null}"""))
        client().loads.list(status = listOf("open", "invoiced"), order = "newest")
        assertEquals("/v1/loads?status=open&status=invoiced&order=newest", take().path)

        // Not the same as no filter: the server refuses it.
        server.enqueue(json("""{"items":[],"nextCursor":null}"""))
        client().loads.list(status = emptyList())
        assertEquals("/v1/loads?status=", take().path)

        server.enqueue(MockResponse().setResponseCode(204))
        client().loads.delete("a/b c")
        assertEquals("/v1/loads/a%2Fb%20c", take().path)

        // A client id that is a web address.
        val id = "https://agent.example/a%20b/client.json?v=1"
        val url = client().transport.url(Operations.idpClientsGet, mapOf("clientId" to id), emptyList())
        assertEquals(id, url.pathSegments.last())
        assertEquals(4, url.pathSegments.size)
        assertEquals(null, url.query)
    }

    @Test
    fun `a new record tells a field left out from one that is none`() {
        val expense = ExpenseCreate(category = "toll", amount = 5.0, paidBy = "driver", tripId = Opt.Value(null), notes = "I-40".orAbsent())
        assertEquals(
            """{"category":"toll","amount":5.0,"paidBy":"driver","notes":"I-40","tripId":null}""",
            client().transport.encode(expense.copy(vendor = null.orAbsent())).toString(),
        )
        // Kept until there is signal, it says the same.
        val kept = OllieJson.encodeToString(ExpenseCreate.serializer(), expense)
        assertEquals(expense, OllieJson.decodeFromString(ExpenseCreate.serializer(), kept))
    }

    @Test
    fun `patch bodies send only the fields named and null clears`() = runTest {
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
        // Empty, but not the end: the server left out what the caller may not see.
        server.enqueue(json("""{"items":[],"nextCursor":"c2"}"""))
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
        assertEquals("/v1/loads?status=open&cursor=c2", take().path)
    }

    @Test
    fun `a page says how many there are`() = runTest {
        server.enqueue(json("""{"items":[],"nextCursor":null,"total":101,"sort":"-unitNumber"}"""))
        val page = client().trucks.list(limit = 50, offset = 100, total = "true")
        assertEquals(101L, page.total)
        assertEquals("-unitNumber", page.sort)
        assertEquals("/v1/trucks?limit=50&offset=100&total=true", take().path)
        server.enqueue(json("""{"items":[],"nextCursor":null}"""))
        assertEquals(null, client().trucks.list().total)
    }

    @Test
    fun `an offset is dropped once there is a cursor`() = runTest {
        server.enqueue(json("""{"items":[{"n":1}],"nextCursor":"c1"}"""))
        server.enqueue(json("""{"items":[{"n":2}],"nextCursor":null}"""))
        client().transport.paginate(
            Operations.trucksList,
            emptyMap(),
            listOf("sort" to "-unitNumber", "offset" to 7L),
            kotlinx.serialization.serializer<Page<JsonObject>>(),
        ).toList()
        assertEquals("/v1/trucks?sort=-unitNumber&offset=7", take().path)
        assertEquals("/v1/trucks?sort=-unitNumber&cursor=c1", take().path)
    }

    @Test
    fun `a write gets one idempotency key reused on retry`() = runTest {
        server.enqueue(problem(503, "unavailable"))
        server.enqueue(MockResponse().setResponseCode(204))
        client().loads.delete("l1")
        val first = take().getHeader("Idempotency-Key")
        val second = take().getHeader("Idempotency-Key")
        assertTrue(first!!.length == 36)
        assertEquals(first, second)
    }

    @Test
    fun `the callers key is used`() = runTest {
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
    fun `nor does OkHttp send it again by itself`() = runTest {
        val answers = listOf(
            MockResponse().setSocketPolicy(SocketPolicy.DISCONNECT_AFTER_REQUEST),
            problem(503, "unavailable").setHeader("Retry-After", "0"),
            problem(408, "timeout"),
        )
        val client = client()
        for ((i, answer) in answers.withIndex()) {
            // It only does so on a connection used before.
            server.enqueue(json("""{"items":[],"nextCursor":null}"""))
            client.loads.list()
            server.enqueue(answer)
            server.enqueue(json("{}"))
            assertFailsWith<OllieException> { client.instance.tenants.inviteOwner("acme", InstanceOwnerInvitation("boss")) }
            assertEquals(3 * i + 2, server.requestCount)
            // Uses up the answer that nobody asked for.
            assertFailsWith<OllieResponseException> { client.loads.get("l1") }
            repeat(3) { take() }
            assertEquals(3 * (i + 1), server.requestCount)
        }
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
            override fun invalidate(refused: String) {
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
    fun `a file is sent again only when it can be read again`() = runTest {
        val bytes = "part".toRequestBody("application/octet-stream".toMediaType())
        val stream = object : RequestBody() {
            override fun contentType() = bytes.contentType()
            override fun isOneShot() = true
            override fun writeTo(sink: BufferedSink) = bytes.writeTo(sink)
        }
        server.enqueue(problem(503, "unavailable"))
        server.enqueue(MockResponse().setResponseCode(204))
        client().v2Import.sendPart("a", bytes)
        assertEquals(listOf("part", "part"), listOf(take(), take()).map { it.body.readUtf8() })
        server.enqueue(problem(503, "unavailable"))
        assertEquals(503, assertFailsWith<OllieApiException> { client().v2Import.sendPart("a", stream) }.status)
        server.enqueue(problem(401, "invalid_token"))
        assertEquals(401, assertFailsWith<OllieApiException> { client().v2Import.sendPart("a", stream) }.status)
        assertEquals(4, server.requestCount)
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
            DocumentUpload(DocumentCreate(type = "pod"), listOf(UploadPage(byteArrayOf(1, 2, 3)))),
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

    @Test
    fun `a download may take longer than the timeout but not go silent`(): Unit = runBlocking {
        val none = RequestOptions(timeoutMillis = 600, retry = RetryPolicy.NONE)
        server.enqueue(MockResponse().setBody("abcdef").throttleBody(1, 250, TimeUnit.MILLISECONDS))
        val slow = client().documents.pageContent("d1", 1, options = none)
        assertEquals("abcdef", withContext(Dispatchers.IO) { slow.string() })
        server.enqueue(MockResponse().setBody("abcdef").setBodyDelay(3, TimeUnit.SECONDS))
        val silent = client().documents.pageContent("d1", 1, options = none)
        assertFailsWith<java.io.InterruptedIOException> { withContext(Dispatchers.IO) { silent.string() } }
        server.enqueue(MockResponse().setBody("abcdef").setHeadersDelay(3, TimeUnit.SECONDS))
        assertFailsWith<OllieTimeoutException> { client().documents.pageContent("d1", 1, options = none) }
    }

    @Test
    fun `a refused unlock says why when the server does`() = runTest {
        val closed = """{"type":"https://olliefms.org/problems/company-closed","status":403}"""
        val auth = DeviceCredential(server.url("/").toString(), "d1", "s3cret")
        server.enqueue(MockResponse().setResponseCode(403).setHeader("Content-Type", "application/problem+json; charset=utf-8").setBody(closed))
        server.enqueue(MockResponse().setResponseCode(403).setHeader("Content-Type", "text/html").setBody("<p>Blocked</p>"))
        server.enqueue(MockResponse().setResponseCode(401).setHeader("Content-Type", "application/problem+json").setBody("not json"))
        val got = List(3) { assertFailsWith<OllieAuthException> { auth.getToken() } }
        assertEquals(listOf(403 to "company-closed", 403 to null, 401 to null), got.map { it.status to it.code })
        assertTrue(got.none { it.signedOut })
    }

    @Test
    fun `a file is sent as the body with its own type`() = runTest {
        server.enqueue(json("{}"))
        client().transport.call(
            Operations.brandLogoSet, emptyMap(), emptyList(), byteArrayOf(1, 2).toRequestBody("image/png".toMediaType()), Decode.Json(JsonObject.serializer()),
        )
        val req = take()
        assertEquals("image/png", req.getHeader("Content-Type"))
        assertEquals(2, req.bodySize)
    }

    @Test
    fun `does not retry sooner than a long Retry-After asks`() = runTest {
        server.enqueue(problem(429, "too-many-requests").setHeader("Retry-After", "60"))
        val e = assertFailsWith<OllieApiException> { client().loads.delete("l1") }
        assertEquals(60_000, e.retryAfterMillis)
        assertEquals(1, server.requestCount)
    }

    @Test
    fun `retries when an answer is cut off half way`() = runTest {
        server.enqueue(json("""{"items":[],"nextCursor":null}""").setSocketPolicy(SocketPolicy.DISCONNECT_DURING_RESPONSE_BODY))
        server.enqueue(json("""{"items":[],"nextCursor":null}"""))
        assertEquals(0, client().loads.list().items.size)
        assertEquals(2, server.requestCount)
    }

    @Test
    fun `a service account finds the authorization server and names the resource`() = runTest {
        val base = server.url("/").toString().trimEnd('/')
        server.enqueue(json("""{"resource":"$base","authorization_servers":["$base/idp"]}"""))
        server.enqueue(json("""{"issuer":"$base/idp","authorization_endpoint":"$base/a","token_endpoint":"$base/t"}"""))
        server.enqueue(json("""{"access_token":"at","expires_in":900}"""))
        assertEquals("at", ClientCredentials(AuthServer.discover(base), "svc", "p w").getToken())
        assertEquals("/.well-known/oauth-protected-resource", take().path)
        assertEquals("/idp/.well-known/openid-configuration", take().path)
        val form = take().body.readUtf8()
        assertTrue("resource=${java.net.URLEncoder.encode(base, "UTF-8")}" in form, form)
    }

    @Test
    fun `renews a refused token once keeps what was not repeated and says when signed out`() = runTest {
        val base = server.url("").toString().trimEnd('/')
        var kept: TokenSet? = TokenSet("at1", refreshToken = "rt1", idToken = "idt", expiresAt = Instant.now().epochSecond + 3600)
        val store = object : TokenStore {
            override suspend fun get() = kept
            override suspend fun set(tokens: TokenSet) {
                kept = tokens
            }
        }
        val auth = RefreshingToken(AuthServer(base, "https://api"), "app", store)
        assertEquals("at1", auth.getToken())
        server.enqueue(json("""{"issuer":"$base","authorization_endpoint":"$base/a","token_endpoint":"$base/t"}"""))
        server.enqueue(json("""{"access_token":"at2","expires_in":900,"refresh_token":"rt2"}"""))
        auth.invalidate("at1")
        assertEquals("at2", auth.getToken())
        auth.invalidate("at1") // Late news of the old token.
        assertEquals("at2", auth.getToken())
        assertEquals(listOf("rt2", "idt"), listOf(kept?.refreshToken, kept?.idToken))
        server.enqueue(json("""{"error":"invalid_grant"}""", 400))
        auth.invalidate("at2")
        assertTrue(assertFailsWith<OllieAuthException> { auth.getToken() }.signedOut)
    }

    @Test
    fun `a renewal does not sign back in a store cleared meanwhile`() = runTest {
        val base = server.url("").toString().trimEnd('/')
        var kept: TokenSet? = TokenSet("at1", refreshToken = "rt1", expiresAt = 1)
        val store = object : TokenStore {
            override suspend fun get() = kept
            override suspend fun set(tokens: TokenSet) {
                kept = tokens
            }
        }
        server.dispatcher = object : okhttp3.mockwebserver.Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                if (request.method == "GET")
                    return json("""{"issuer":"$base","authorization_endpoint":"$base/a","token_endpoint":"$base/t"}""")
                kept = null
                return json("""{"access_token":"at2","expires_in":900,"refresh_token":"rt2"}""")
            }
        }
        val auth = RefreshingToken(AuthServer(base, null), "app", store)
        assertTrue(assertFailsWith<OllieAuthException> { auth.getToken() }.signedOut)
        assertEquals(null, kept)
    }

    @Test
    fun `a field an update must carry is sent as given null included`() {
        val rate = { v: Double? -> PayRatesPatch(tonuPay = Opt.Value(v)) }
        assertEquals(
            """{"payRates":{"tonuPay":75.0},"was":{"payRates":{"tonuPay":null}}}""",
            client().transport.encode(TripPayCorrection(payRates = Opt.Value(rate(75.0)), was = TripPayRead(payRates = rate(null)))).toString(),
        )
        assertEquals("""{"ignoreReason":null}""", client().transport.encode(BankLinePatch(ignoreReason = null)).toString())
    }

    @Test
    fun `an update can clear a rate and leave the others`() {
        val rates = PayRatesPatch(loadedRatePerMile = Opt.Value(null), flatPerTrip = Opt.Value(5.0))
        assertEquals(
            """{"payRates":{"loadedRatePerMile":null,"flatPerTrip":5.0}}""",
            client().transport.encode(TripPatch(payRates = Opt.Value(rates))).toString(),
        )
    }

    @Test
    fun `reads the load a driver sees`() = runTest {
        server.enqueue(json("""{"items":[{"id":"a","loadNumber":"L1","hazmat":false,"specialInstructions":null}],"nextCursor":null}"""))
        assertEquals("L1", client().loads.list().items.single().loadNumber)
    }

    @Test
    fun `refuses what would quietly do something else`() = runTest {
        for (id in listOf("", ".", ".."))
            assertFailsWith<IllegalArgumentException> { client().loads.get(id) }
        assertFailsWith<IllegalArgumentException> { client().loads.list(options = RequestOptions(idempotencyKey = "k")) }
        assertEquals(0, server.requestCount)
    }

    @Test
    fun `an answer that is not from the server is an OllieException`() = runTest {
        server.enqueue(MockResponse().setBody("<html></html>"))
        assertFailsWith<OllieResponseException> { client().loads.list() }
        server.enqueue(json("""{"title":{"a":1}}""", 400))
        assertEquals(null, assertFailsWith<OllieApiException> { client().loads.list() }.title)
        server.enqueue(MockResponse().setBody("<html></html>"))
        assertFailsWith<OllieAuthException> {
            client(DeviceCredential(server.url("/").toString(), "d1", "s")).loads.list()
        }
    }

    // Android refuses network reads on the main thread, and closing an HTTP/1
    // answer reads: this socket does the same.
    @Test
    fun `cancelling never touches the network on the callers thread nor throws`(): Unit = runBlocking {
        val main = java.util.concurrent.Executors.newSingleThreadExecutor { Thread(it, "main-ui") }.asCoroutineDispatcher()
        val sockets = object : javax.net.SocketFactory() {
            override fun createSocket() = object : java.net.Socket() {
                override fun getInputStream(): java.io.InputStream = object : java.io.FilterInputStream(super.getInputStream()) {
                    override fun read(b: ByteArray, off: Int, len: Int): Int {
                        check(!Thread.currentThread().name.startsWith("main-ui")) { "Network on the main thread" }
                        return super.read(b, off, len)
                    }
                }
            }
            override fun createSocket(host: String?, port: Int) = throw UnsupportedOperationException()
            override fun createSocket(host: String?, port: Int, local: java.net.InetAddress?, localPort: Int) = throw UnsupportedOperationException()
            override fun createSocket(host: java.net.InetAddress?, port: Int) = throw UnsupportedOperationException()
            override fun createSocket(host: java.net.InetAddress?, port: Int, local: java.net.InetAddress?, localPort: Int) = throw UnsupportedOperationException()
        }
        val http = OkHttpClient.Builder().socketFactory(sockets).build()
        val client = OllieClient(server.url("/").toString(), org.olliefms.sdk.auth.StaticToken("t"), http = http)
        val uncaught = java.util.concurrent.CopyOnWriteArrayList<Throwable>()
        val scope = CoroutineScope(main + SupervisorJob() + CoroutineExceptionHandler { _, e -> uncaught += e })
        repeat(3) {
            server.enqueue(MockResponse().setBody("x".repeat(100_000)).throttleBody(1_000, 100, TimeUnit.MILLISECONDS))
            val call = scope.launch { client.loads.list() }
            delay(400)
            call.cancelAndJoin()
            server.enqueue(MockResponse().setHeader("Content-Type", "text/event-stream").setChunkedBody(": hi\n\n".repeat(2_000), 8).throttleBody(64, 100, TimeUnit.MILLISECONDS))
            val stream = scope.launch { client.events.stream().collect { } }
            delay(400)
            stream.cancelAndJoin()
        }
        server.enqueue(MockResponse().setResponseCode(204))
        scope.launch { client.loads.delete("l1") }.join()
        assertEquals(emptyList(), uncaught.toList())
        main.close()
    }

    @Test
    fun `says which fields a validation error is about`() = runTest {
        server.enqueue(json("""{"detail":"Invalid","errors":[{"path":"name","message":"Required"},null]}""", 400))
        val e = assertFailsWith<OllieApiException> { client().loads.list() }
        assertEquals(listOf(FieldError("name", "Required")), e.fields)
        assertTrue("(name: Required)" in e.message!!)
    }

    @Test
    fun `reach follows the scopes held`() {
        val held = listOf("acme:loads:read:self", "acme:trips:read")
        assertEquals(Reach.OWN, Operations.loadsList.reach(held, "acme:"))
        assertEquals(Reach.ALL, Operations.tripsList.reach(held, "acme:"))
        assertEquals(Reach.NONE, Operations.loadsCreate.reach(held, "acme:"))
        assertEquals(Reach.ALL, Operations.meGet.reach(emptyList(), "acme:"))
    }

    @Test
    fun `reach follows the features switched on`() {
        val held = listOf("loads:read", "loads:invoice")
        val on = listOf("ifta")
        assertEquals(Reach.ALL, Operations.invoicesCreate.reach(held, ""))
        assertEquals(Reach.NONE, Operations.invoicesCreate.reach(held, "", on))
        assertEquals(Reach.ALL, Operations.invoicesCreate.reach(held, "", listOf("invoicing")))
        assertEquals(listOf(Reach.ALL, Reach.ALL), listOf(Operations.invoicesVoid, Operations.invoicesList).map { it.reach(held, "", on) })
        assertEquals(listOf(false, true), listOf(Operations.invoicesList, Operations.loadsList).map { it.featureOn(on) })
        assertTrue(Operations.invoicesList.featureOn(null))
    }

    @Test
    fun `hours offered for a time parked are sent as they are`() = runTest {
        val ready = """{"asOf":"2026-12-24T03:00:00.000Z","status":"driving","driveMinutes":300,"windowMinutes":0,"cycleMinutes":2000,"breakMinutes":120,"restingSince":null,"recapMinutes":[60,0]}"""
        val offered = OllieJson.decodeFromString(org.olliefms.sdk.models.HosHoursReady.serializer(), ready)
        server.enqueue(problem(409, "conflict"))
        assertFailsWith<OllieApiException> { client().hos.hours.create(offered.toEntry("d1")) }
        assertEquals(OllieJson.parseToJsonElement("""{"driverId":"d1",${ready.drop(1)}"""), OllieJson.parseToJsonElement(take().body.readUtf8()))
    }

    @Test
    fun `hours saved by an older server are read without restBroken`() = runTest {
        val row = """{"id":"h1","driverId":"d1","asOf":"2026-12-24T03:00:00.000Z","status":"driving","driveMinutes":300,"windowMinutes":0,"cycleMinutes":2000,"breakMinutes":120,"restingSince":null,"recapMinutes":[],"split":null,"source":"device","notes":null,"createdBy":"p1","createdAt":"2026-12-24T03:00:00.000Z"""
        server.enqueue(json("""$row"}""", 201))
        server.enqueue(json("""$row","restBroken":true}""", 201))
        val body = org.olliefms.sdk.models.HosHoursCreate(status = "driving", driveMinutes = 300, windowMinutes = 0, cycleMinutes = 2000)
        assertEquals(listOf(null, true), List(2) { client().hos.hours.create(body).restBroken })
    }

    @Test
    fun `reads a route leg with a line on one side of the truck only`() {
        val leg = OllieJson.decodeFromString(
            org.olliefms.sdk.models.RouteLeg.serializer(),
            """{"fromStopId":null,"stopId":"s","loaded":true,"kind":"road","provider":"highways","progress":"ahead","miles":12,"hazmat":"none","issue":null,
                "driven":null,"ahead":{"type":"LineString","coordinates":[[-96.75,32.75],[-97.25,31.5]]}}""",
        )
        assertEquals(null, leg.driven)
        assertEquals(listOf(-97.25, 31.5), leg.ahead?.coordinates?.last())
        assertEquals(12.0, leg.miles)
    }
}
