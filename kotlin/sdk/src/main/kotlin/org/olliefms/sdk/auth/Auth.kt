package org.olliefms.sdk.auth

import java.time.Instant
import java.util.Base64
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.withContext
import kotlinx.serialization.KSerializer
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import okhttp3.FormBody
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.olliefms.sdk.OllieAuthException
import org.olliefms.sdk.OllieJson
import org.olliefms.sdk.awaitText
import org.olliefms.sdk.problemCode

/**
 * Where the client gets its bearer token. The client asks before each request,
 * and calls [invalidate] once when the server answers 401, naming the token it
 * refused, then asks again and retries that request once.
 */
public interface TokenProvider {
    public suspend fun getToken(): String
    public fun invalidate(refused: String) {}
}

/** A fixed token: from any identity provider, a script, or a test. */
public class StaticToken(private val token: String) : TokenProvider {
    override suspend fun getToken(): String = token
}

/** A token and when it stops working. */
public data class ExpiringToken(val token: String, val expiresAt: Instant)

/**
 * Caches a token source: one fetch at a time however many requests wait on
 * it, and a new one a minute before expiry or after [invalidate].
 */
public open class CachedToken(
    private val clock: () -> Instant = Instant::now,
    private val fetch: suspend () -> ExpiringToken,
) : TokenProvider {
    private val mutex = Mutex()

    @Volatile
    private var current: ExpiringToken? = null

    override suspend fun getToken(): String {
        fresh()?.let { return it }
        return mutex.withLock {
            fresh() ?: fetch().also { current = it }.token
        }
    }

    private fun fresh(): String? = current?.takeIf { it.expiresAt.minusSeconds(EXPIRY_SKEW_SECONDS).isAfter(clock()) }?.token

    // Several requests can be refused with one token. Only the first drops it:
    // by the time the others say so, a new one may be here.
    override fun invalidate(refused: String) {
        synchronized(this) {
            if (current?.token == refused) current = null
        }
    }

    public companion object {
        /** Renew this long before a token expires, so a request never carries one that lapses in flight. */
        public const val EXPIRY_SKEW_SECONDS: Long = 60
    }
}

private val JSON_MEDIA = "application/json".toMediaType()

// Following a redirect would send the secret in the body to wherever it points.
private fun OkHttpClient.withoutRedirects() = newBuilder().followRedirects(false).build()

private fun <T> answer(serializer: KSerializer<T>, text: String, what: String): T = try {
    OllieJson.decodeFromString(serializer, text)
} catch (e: IllegalArgumentException) {
    throw OllieAuthException("$what got an answer that is not the server's", cause = e)
}

/**
 * A truck device's credential: unlocks with the device secret
 * (POST /v1/devices/{id}/unlock) and unlocks again shortly before the
 * `olldv_` bearer expires. Keep the secret in the platform's secure storage
 * (Android Keystore-backed EncryptedSharedPreferences or DataStore).
 */
public class DeviceCredential(
    baseUrl: String,
    deviceId: String,
    secret: String,
    http: OkHttpClient = OkHttpClient(),
    clock: () -> Instant = Instant::now,
) : CachedToken(clock, {
    // A URL resolves dots: the secret would go to another operation.
    require(deviceId !in setOf("", ".", "..")) { "\"$deviceId\" cannot be a device id" }
    val url = baseUrl.trimEnd('/').toHttpUrl().newBuilder()
        .addPathSegments("v1/devices").addPathSegment(deviceId).addPathSegment("unlock").build()
    val body = OllieJson.encodeToString(JsonObject.serializer(), buildJsonObject { put("secret", secret) })
    val (res, text) = http.withoutRedirects().newCall(Request.Builder().url(url).post(body.toRequestBody(JSON_MEDIA)).build()).awaitText()
    if (!res.isSuccessful) {
        val code = problemCode(res.header("Content-Type"), text)
        throw OllieAuthException("Device unlock failed (${res.code}${code?.let { ": $it" }.orEmpty()})", res.code, code = code)
    }
    val unlocked = answer(Unlocked.serializer(), text, "Device unlock")
    val expiresAt = runCatching { Instant.parse(unlocked.expiresAt) }.getOrElse { throw OllieAuthException("Device unlock gave no expiry", cause = it) }
    ExpiringToken(unlocked.token, expiresAt)
})

@Serializable
private data class Unlocked(val token: String, val expiresAt: String)

/**
 * Where to sign in: [discover] asks the OllieFMS server who its authorization
 * server is; the other constructor names one outright.
 */
public class AuthServer private constructor(
    private val baseUrl: String?,
    private val issuer: String?,
    private val resource: String?,
    private val http: OkHttpClient,
) {
    /**
     * An issuer (the server's own is `<baseUrl>/idp`), and the API's resource
     * identifier (API_RESOURCE), which the built-in authorization server
     * requires with every request.
     */
    public constructor(issuer: String, resource: String?, http: OkHttpClient = OkHttpClient()) :
        this(null, issuer, resource, http)

    private val mutex = Mutex()
    private var found: AuthEndpoints? = null

    /** Reads the server's metadata and the issuer's discovery document, once. */
    public suspend fun endpoints(): AuthEndpoints = mutex.withLock {
        found ?: read().also { found = it }
    }

    private suspend fun read(): AuthEndpoints {
        var issuer = this.issuer
        var resource = this.resource
        var scopes = emptyList<String>()
        if (issuer == null) {
            val meta = get("${baseUrl!!.trimEnd('/')}/.well-known/oauth-protected-resource", ResourceMetadata.serializer())
            issuer = meta.authorizationServers.firstOrNull()
                ?: throw OllieAuthException("$baseUrl names no authorization server")
            resource = meta.resource
            scopes = meta.scopesSupported
        }
        val doc = get("${issuer.trimEnd('/')}/.well-known/openid-configuration", Discovery.serializer())
        if (doc.issuer.trimEnd('/') != issuer.trimEnd('/'))
            throw OllieAuthException("Discovery for $issuer names another issuer, ${doc.issuer}")
        return AuthEndpoints(doc.issuer, resource, scopes, doc.authorizationEndpoint, doc.tokenEndpoint, doc.revocationEndpoint, doc.endSessionEndpoint)
    }

    private suspend fun <T> get(url: String, serializer: KSerializer<T>): T {
        val (res, text) = http.newCall(Request.Builder().url(url).header("Accept", "application/json").build()).awaitText()
        if (!res.isSuccessful) throw OllieAuthException("Reading $url failed (${res.code})", res.code)
        return answer(serializer, text, "Reading $url")
    }

    public companion object {
        /** The authorization server the OllieFMS server at [baseUrl] names in its metadata (RFC 9728). */
        public fun discover(baseUrl: String, http: OkHttpClient = OkHttpClient()): AuthServer =
            AuthServer(baseUrl, null, null, http)
    }
}

/** What an app needs to sign a user in: hand these to your platform's OAuth library. */
public data class AuthEndpoints(
    val issuer: String,
    /** Send as `resource` with the authorization, token and refresh requests. */
    val resource: String?,
    /** The scopes the server offers its users, with their prefix, when read from it. */
    val scopes: List<String>,
    val authorization: String,
    val token: String,
    val revocation: String?,
    val endSession: String?,
)

@Serializable
private data class ResourceMetadata(
    val resource: String,
    @SerialName("authorization_servers") val authorizationServers: List<String> = emptyList(),
    @SerialName("scopes_supported") val scopesSupported: List<String> = emptyList(),
)

@Serializable
private data class Discovery(
    val issuer: String,
    @SerialName("authorization_endpoint") val authorizationEndpoint: String,
    @SerialName("token_endpoint") val tokenEndpoint: String,
    @SerialName("revocation_endpoint") val revocationEndpoint: String? = null,
    @SerialName("end_session_endpoint") val endSessionEndpoint: String? = null,
)

/** The built-in authorization server's issuer for a server URL: `<baseUrl>/idp`. */
public fun builtinIssuer(baseUrl: String): String = "${baseUrl.trimEnd('/')}/idp"

/** A token endpoint's answer. */
@Serializable
public data class TokenSet(
    @SerialName("access_token") val accessToken: String,
    @SerialName("token_type") val tokenType: String = "Bearer",
    @SerialName("expires_in") val expiresIn: Long? = null,
    @SerialName("refresh_token") val refreshToken: String? = null,
    @SerialName("id_token") val idToken: String? = null,
    val scope: String? = null,
    /** Epoch seconds, added by the SDK from expires_in. */
    @SerialName("expires_at") val expiresAt: Long? = null,
)

/** How a confidential client proves itself at the token endpoint. */
public enum class ClientAuthMethod { CLIENT_SECRET_BASIC, CLIENT_SECRET_POST }

private suspend fun tokenRequest(
    http: OkHttpClient,
    endpoint: String,
    params: Map<String, String?>,
    clientId: String,
    clientSecret: String?,
    method: ClientAuthMethod,
): TokenSet {
    val form = FormBody.Builder()
    params.forEach { (k, v) -> if (v != null) form.add(k, v) }
    val req = Request.Builder().url(endpoint).header("Accept", "application/json")
    if (clientSecret != null && method == ClientAuthMethod.CLIENT_SECRET_BASIC) {
        val enc = { s: String -> java.net.URLEncoder.encode(s, "UTF-8") }
        val basic = Base64.getEncoder().encodeToString("${enc(clientId)}:${enc(clientSecret)}".toByteArray())
        req.header("Authorization", "Basic $basic")
    } else {
        form.add("client_id", clientId)
        if (clientSecret != null) form.add("client_secret", clientSecret)
    }
    val (res, text) = http.withoutRedirects().newCall(req.post(form.build()).build()).awaitText()
    if (!res.isSuccessful) {
        val error = runCatching { OllieJson.decodeFromString(TokenError.serializer(), text) }.getOrNull()
        val why = listOfNotNull(error?.error ?: res.code.toString(), error?.description).joinToString(": ")
        throw OllieAuthException("Token request failed: $why", res.code, code = error?.error)
    }
    val set = answer(TokenSet.serializer(), text, "The token request")
    return if (set.expiresIn != null) set.copy(expiresAt = Instant.now().epochSecond + set.expiresIn) else set
}

@Serializable
private data class TokenError(val error: String? = null, @SerialName("error_description") val description: String? = null)

private fun TokenSet.expiry(): Instant = expiresAt?.let { Instant.ofEpochSecond(it) } ?: Instant.MAX

/** A service account: OAuth client_credentials, cached and renewed before it expires. */
public class ClientCredentials(
    server: AuthServer,
    clientId: String,
    clientSecret: String,
    /** Space-separated. Default: what the client was registered with. */
    scope: String? = null,
    method: ClientAuthMethod = ClientAuthMethod.CLIENT_SECRET_BASIC,
    http: OkHttpClient = OkHttpClient(),
) : CachedToken(fetch = {
    val at = server.endpoints()
    val params = mapOf("grant_type" to "client_credentials", "scope" to scope, "resource" to at.resource)
    val set = tokenRequest(http, at.token, params, clientId, clientSecret, method)
    ExpiringToken(set.accessToken, set.expiry())
})

/**
 * Where an app keeps a signed-in user's tokens, in the platform's secure
 * storage. It is read for every request, so once it gives null the client is
 * signed out; keep a copy in memory if reading is slow.
 */
public interface TokenStore {
    public suspend fun get(): TokenSet?
    public suspend fun set(tokens: TokenSet)
}

/**
 * A signed-in user's access token, renewed with its refresh token before it
 * expires. Sign the user in with your platform's OAuth library (AppAuth on
 * Android), giving it [AuthServer.endpoints] and `resource`, and put the tokens
 * in the [store]. Use one RefreshingToken for the whole app: a refresh token
 * works once, and using it twice ends the sign-in.
 *
 * Throws [OllieAuthException] with `signedOut` true when the sign-in is over.
 */
public class RefreshingToken(
    private val server: AuthServer,
    private val clientId: String,
    private val store: TokenStore,
    private val clientSecret: String? = null,
    private val http: OkHttpClient = OkHttpClient(),
) : TokenProvider {
    // Tokens the server refused since the last renewal.
    private val refused: MutableSet<String> = java.util.concurrent.ConcurrentHashMap.newKeySet()

    private val renewing = Mutex()

    private fun good(t: TokenSet) = t.accessToken !in refused &&
        t.expiry().minusSeconds(CachedToken.EXPIRY_SKEW_SECONDS).isAfter(Instant.now())

    private suspend fun stored(): TokenSet = store.get() ?: throw signedOut("Nobody is signed in")

    override suspend fun getToken(): String {
        stored().let { if (good(it)) return it.accessToken }
        return renewing.withLock { renew() }
    }

    private suspend fun renew(): String {
        val tokens = stored()
        if (good(tokens)) return tokens.accessToken
        val refresh = tokens.refreshToken ?: throw signedOut("The access token ran out and there is no refresh token")
        val at = server.endpoints()
        // Once sent, the refresh token is spent: a caller that stops waiting must
        // not keep the new one from being stored.
        return withContext(NonCancellable) {
            val next = tokenRequest(
                http,
                at.token,
                mapOf("grant_type" to "refresh_token", "refresh_token" to refresh, "resource" to at.resource),
                clientId,
                clientSecret,
                ClientAuthMethod.CLIENT_SECRET_BASIC,
            )
            // The store may have been cleared, or have taken another sign-in,
            // while this was out: that stands, and these tokens are not put back.
            val now = stored()
            if (now.refreshToken != refresh) return@withContext now.accessToken
            store.set(next.copy(refreshToken = next.refreshToken ?: refresh, idToken = next.idToken ?: tokens.idToken))
            refused.clear()
            next.accessToken
        }
    }

    private fun signedOut(message: String) = OllieAuthException(message, code = "signed_out")

    override fun invalidate(refused: String) {
        this.refused += refused
    }
}
