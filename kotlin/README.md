# OllieFMS Kotlin SDK

Kotlin client for the [OllieFMS](https://github.com/olliefms/olliefms-server) fleet management server, for
Android apps (the truck tablet) and JVM services. Coroutines, OkHttp and kotlinx.serialization; Java 11
bytecode, so it runs on Android minSdk 26.

```kotlin
val baseUrl = "https://fleet.example.com"
val client = OllieClient(
    baseUrl = baseUrl,
    auth = DeviceCredential(baseUrl, deviceId = enrolment.deviceId, secret = enrolment.secret),
)

val trips = client.trips.list(status = "dispatched")
client.trips.listAll(truckId = truckId).collect { trip -> show(trip) }
client.positions.send(PositionBatch(listOf(PositionBatchPositionsItem(recordedAt = now, lat = lat, lng = lng))))
```

Every server operation is a suspend function named after its operation id: `trips.list` is
`client.trips.list()`, `idp.users.create` is `client.idp.users.create()`. Path parameters come first, then
the body, then query parameters as named arguments, then `options`. Models are generated into
`org.olliefms.sdk.models` from the server's OpenAPI document. Enum fields are plain strings, so a value added
by a newer server still decodes; the known values are constants such as `TripStatusValues`.

## Signing in

| Who | Provider |
| --- | --- |
| A truck device | `DeviceCredential(baseUrl, deviceId, secret)` |
| A service account | `ClientCredentials(issuer, clientId, clientSecret, scope)` |
| A signed-in user | sign in with AppAuth (authorization code + PKCE), then `RefreshingToken(issuer, clientId, tokens, onTokens = { save(it) })` |
| Any token you already have | `StaticToken(token)` |

`issuer` is `builtinIssuer(baseUrl)` for the server's built-in authorization server, or your identity
provider's. Providers cache the token, renew it a minute before it expires, and share one renewal between
concurrent calls. On a 401 the client drops the token, gets a new one and retries once. Keep a device
secret in Keystore-backed storage.

## Partial updates

PATCH bodies use `Opt<T>`: a field left as `Opt.Absent` is not sent and stays as it is; `Opt.Value(x)` sets
it; `Opt.Value(null)` clears a field that can be cleared.

```kotlin
client.trips.update(tripId, TripPatch(truckId = Opt.Value(truckId), notes = Opt.Value(null)))
```

## Writes, idempotency and retries

Each write the server takes an `Idempotency-Key` on gets a fresh key per call, reused on the SDK's own
retries. To retry safely across app restarts or long losses of signal, make the key yourself, store it with
the pending action, and pass `RequestOptions(idempotencyKey = key)`. Position batches are safe to resend
as they are: the server ignores a point it already has for the same time.

Calls are retried on network errors, 429 (Retry-After), 502, 503, 504 and 409 `idempotency-in-progress`, up
to 3 attempts with jittered backoff; reads always, writes only with a key or when safe to repeat. Set
`retry = RetryPolicy(...)` or `RetryPolicy.NONE` on the client or per call.

## Errors

`OllieApiException` (`status`, `code` such as `insufficient_scope` or `not-found`, `title`, `detail`),
`OllieNetworkException`, `OllieTimeoutException`, `OllieAuthException`; all extend `OllieException`.

## Building

```bash
./gradlew test        # unit tests against MockWebServer
./gradlew publishToMavenLocal
```

Generated sources live in `sdk/src/main/kotlin/org/olliefms/sdk/generated/`; regenerate them from the repo
root with `npm run generate`, never by hand.

## Coming next

Event and notification streams as `Flow`s, and a `PositionReporter` that queues positions durably and sends
them in batches for the truck tablet.
