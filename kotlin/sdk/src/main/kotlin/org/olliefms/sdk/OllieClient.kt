package org.olliefms.sdk

import java.util.concurrent.TimeUnit
import okhttp3.OkHttpClient
import org.olliefms.sdk.auth.StaticToken
import org.olliefms.sdk.auth.TokenProvider

/**
 * An OllieFMS client: `client.loads.list()`, `client.trips.update(id, patch)`,
 * and so on, one suspend function per server operation.
 *
 * ```
 * val client = OllieClient(
 *     baseUrl = "https://fleet.example.com",
 *     auth = DeviceCredential("https://fleet.example.com", deviceId, secret),
 * )
 * val trips = client.trips.list(status = TripStatusValues.DISPATCHED)
 * ```
 */
public class OllieClient private constructor(
    /** The transport, for calling an operation by its [OperationMeta]. */
    public val transport: Transport,
) : OllieApi(transport) {
    public constructor(
        /** The server's base URL, such as https://fleet.example.com. */
        baseUrl: String,
        /** Where tokens come from; null for public calls only. */
        auth: TokenProvider? = null,
        /** Share your app's OkHttpClient to share its connection pool, interceptors and proxy settings. */
        http: OkHttpClient = OkHttpClient.Builder().readTimeout(0, TimeUnit.MILLISECONDS).build(),
        /**
         * Per-attempt timeout. Default 30 seconds, or five minutes for a file sent or
         * fetched. For one fetched it is the longest silence, not the whole download.
         */
        timeoutMillis: Long? = null,
        retry: RetryPolicy = RetryPolicy(),
        /** Headers sent on every request. */
        headers: Map<String, String> = emptyMap(),
    ) : this(Transport(baseUrl, auth, http, timeoutMillis, retry, headers))

    public companion object {
        /** A client with a fixed bearer token. */
        public fun withToken(baseUrl: String, token: String): OllieClient = OllieClient(baseUrl, StaticToken(token))
    }
}
