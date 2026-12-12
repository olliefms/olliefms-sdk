package org.olliefms.sdk.auth

import java.time.Instant
import java.util.Base64
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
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
import org.olliefms.sdk.await

/**
 * Where the client gets its bearer token. The client asks before each request,
 * and calls [invalidate] once when the server answers 401, then asks again and
 * retries that request once.
 */
public interface TokenProvider {
    public suspend fun getToken(): String
    public fun invalidate() {}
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

    override fun invalidate() {
        current = null
    }

    public companion object {
        /** Renew this long before a token expires, so a request never carries one that lapses in flight. */
        public const val EXPIRY_SKEW_SECONDS: Long = 60
    }
}

private val JSON_MEDIA = "application/json".toMediaType()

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
    val url = baseUrl.trimEnd('/').toHttpUrl().newBuilder()
        .addPathSegments("v1/devices").addPathSegment(deviceId).addPathSegment("unlock").build()
    val body = OllieJson.encodeToString(JsonObject.serializer(), buildJsonObject { put("secret", secret) })
    val res = http.newCall(Request.Builder().url(url).post(body.toRequestBody(JSON_MEDIA)).build()).await()
    res.use {
        if (!it.isSuccessful) throw OllieAuthException("Device unlock failed (${it.code})", it.code)
        val unlocked = OllieJson.decodeFromString(Unlocked.serializer(), it.body!!.string())
        ExpiringToken(unlocked.token, Instant.parse(unlocked.expiresAt))
    }
})

@Serializable
private data class Unlocked(val token: String, val expiresAt: String)

/** The parts of an OpenID Provider's discovery document the SDK uses. */
@Serializable
public data class Discovery(
    val issuer: String,
    @SerialName("authorization_endpoint") val authorizationEndpoint: String,
    @SerialName("token_endpoint") val tokenEndpoint: String,
)

/** The built-in authorization server's issuer for a server URL: `<baseUrl>/idp`. */
public fun builtinIssuer(baseUrl: String): String = "${baseUrl.trimEnd('/')}/idp"

/** Reads `<issuer>/.well-known/openid-configuration`. */
public suspend fun discover(issuer: String, http: OkHttpClient = OkHttpClient()): Discovery {
    val url = "${issuer.trimEnd('/')}/.well-known/openid-configuration"
    http.newCall(Request.Builder().url(url).build()).await().use {
        if (!it.isSuccessful) throw OllieAuthException("Discovery failed for $issuer (${it.code})", it.code)
        return OllieJson.decodeFromString(Discovery.serializer(), it.body!!.string())
    }
}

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

internal suspend fun tokenRequest(
    http: OkHttpClient,
    endpoint: String,
    params: Map<String, String>,
    clientId: String,
    clientSecret: String?,
    method: ClientAuthMethod,
): TokenSet {
    val form = FormBody.Builder()
    params.forEach { (k, v) -> form.add(k, v) }
    val req = Request.Builder().url(endpoint).header("Accept", "application/json")
    if (clientSecret != null && method == ClientAuthMethod.CLIENT_SECRET_BASIC) {
        val enc = { s: String -> java.net.URLEncoder.encode(s, "UTF-8") }
        val basic = Base64.getEncoder().encodeToString("${enc(clientId)}:${enc(clientSecret)}".toByteArray())
        req.header("Authorization", "Basic $basic")
    } else {
        form.add("client_id", clientId)
        if (clientSecret != null) form.add("client_secret", clientSecret)
    }
    http.newCall(req.post(form.build()).build()).await().use {
        val text = it.body?.string().orEmpty()
        if (!it.isSuccessful) throw OllieAuthException("Token request failed (${it.code}): $text", it.code)
        val set = OllieJson.decodeFromString(TokenSet.serializer(), text)
        return if (set.expiresIn != null) set.copy(expiresAt = Instant.now().epochSecond + set.expiresIn) else set
    }
}

private fun TokenSet.expiry(): Instant = expiresAt?.let { Instant.ofEpochSecond(it) } ?: Instant.MAX

/** A service account: OAuth client_credentials, cached and renewed before it expires. */
public class ClientCredentials(
    issuer: String,
    clientId: String,
    clientSecret: String,
    scope: String? = null,
    method: ClientAuthMethod = ClientAuthMethod.CLIENT_SECRET_BASIC,
    http: OkHttpClient = OkHttpClient(),
) : CachedToken(fetch = {
    val endpoint = discover(issuer, http).tokenEndpoint
    val params = buildMap {
        put("grant_type", "client_credentials")
        if (scope != null) put("scope", scope)
    }
    val set = tokenRequest(http, endpoint, params, clientId, clientSecret, method)
    ExpiringToken(set.accessToken, set.expiry())
})

/**
 * A signed-in user's access token, renewed with its refresh token before it
 * expires. Sign the user in with your platform's OAuth library (AppAuth on
 * Android) and hand the tokens here. [onTokens] gets each new set: store it,
 * since the refresh token may rotate.
 */
public class RefreshingToken(
    issuer: String,
    clientId: String,
    tokens: TokenSet,
    clientSecret: String? = null,
    onTokens: suspend (TokenSet) -> Unit = {},
    http: OkHttpClient = OkHttpClient(),
) : TokenProvider {
    private var tokens = tokens
    private var first = true
    private val cache = CachedToken {
        val now = Instant.now()
        if (first && this.tokens.expiry().minusSeconds(CachedToken.EXPIRY_SKEW_SECONDS).isAfter(now)) {
            first = false
            return@CachedToken ExpiringToken(this.tokens.accessToken, this.tokens.expiry())
        }
        first = false
        val refresh = this.tokens.refreshToken
            ?: throw OllieAuthException("The access token expired and there is no refresh token")
        val endpoint = discover(issuer, http).tokenEndpoint
        val next = tokenRequest(
            http,
            endpoint,
            mapOf("grant_type" to "refresh_token", "refresh_token" to refresh),
            clientId,
            clientSecret,
            if (clientSecret == null) ClientAuthMethod.CLIENT_SECRET_POST else ClientAuthMethod.CLIENT_SECRET_BASIC,
        )
        this.tokens = next.copy(refreshToken = next.refreshToken ?: refresh)
        onTokens(this.tokens)
        ExpiringToken(this.tokens.accessToken, this.tokens.expiry())
    }

    override suspend fun getToken(): String = cache.getToken()
    override fun invalidate(): Unit = cache.invalidate()
}
