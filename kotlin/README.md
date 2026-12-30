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

val trips = client.trips.list(status = listOf("dispatched", "in_transit"))
client.trips.listAll(truckId = truckId).collect { trip -> show(trip) }
client.positions.send(PositionBatch(listOf(PositionBatchPositionsItem(recordedAt = now, lat = lat, lng = lng))))
```

Every server operation is a suspend function named after its operation id: `trips.list` is
`client.trips.list()`, `idp.users.create` is `client.idp.users.create()`. Path parameters come first, then
the body, then query parameters as named arguments, then `options`. Models are generated into
`org.olliefms.sdk.models` from the server's OpenAPI document. Enum fields are plain strings, so a value added
by a newer server still decodes; the known values are constants such as `TripStatusValues`.

A filter that takes several values takes a `List`. Leave it out for no filter: an empty list is refused (400).

`list()` answers a `Page`; the `listAll()` flows follow its cursor to the end. To show pages by number, pass
`offset`, and `total = "true"` to get `Page.total`. It is null from a list that can't count and from an older
server, which both answer their first page whatever the `offset`. Thirteen lists take `sort`, such as `"unitNumber"` or
`"-unitNumber"`, in place of `order`. `Page.sort` repeats it, and is null from a server too old to sort.

## Signing in

| Who | Provider |
| --- | --- |
| A truck device | `DeviceCredential(baseUrl, deviceId, secret)` |
| A service account | `ClientCredentials(AuthServer.discover(baseUrl), clientId, clientSecret, scope)` |
| A signed-in user | sign in with AppAuth (authorization code + PKCE), then `RefreshingToken(server, clientId, store)` |
| Any token you already have | `StaticToken(token)` |

`AuthServer.discover(baseUrl)` asks the OllieFMS server who signs its users in, the built-in authorization
server or an external identity provider; `AuthServer(issuer, resource)` names one outright. For AppAuth, take
the addresses from `server.endpoints()` and send its `resource` as an additional parameter. Providers cache
the token, renew it a minute before it expires, and share one renewal between concurrent calls. On a 401 the
client drops the token, gets a new one and retries once. Keep a device secret, and a `TokenStore`, in
Keystore-backed storage. A refresh token works once: use one `RefreshingToken` for the whole app. An
`OllieAuthException` with `signedOut` true means only signing in again helps.

### Pairing a tablet

The office makes a code (`devices.createPairingCode`) that works once, for 15 minutes. The tablet trades it for its
own credential, without signing in first:

```kotlin
val paired = OllieClient(baseUrl).devices.pair(DevicesPairRequest(code))
keep(paired.device.id, paired.secret) // shown this once: Keystore-backed storage
val client = OllieClient(baseUrl, DeviceCredential(baseUrl, paired.device.id, paired.secret))
```

If the answer is lost, or the code is refused after a dropped connection, make another code. What the company lets
the tablet do is in `client.me.get().tablet`. Go by that rather than by scopes: `reach` cannot tell that the permit
book is switched off. Asking for something switched off throws an `OllieApiException` with the code
`tablet-feature-off`: read `me` again.

## Reporting positions

```kotlin
val reporter = PositionReporter(client, FilePositionQueue(File(filesDir, "positions")))
serviceScope.launch { reporter.run() }

// In the location callback of your foreground service:
reporter.record(
    location.latitude, location.longitude, Instant.ofEpochMilli(location.time),
    accuracyMeters = location.accuracy.toDouble(), speedMph = location.speed * 2.23694,
)

// For the status line:
reporter.status.collect { show(it.queued, it.lastSentAt, it.lastError) }
```

Points are written to disk before `record` returns and leave only when the server has them, so they survive a
restart, a crash and days without signal. They go out in batches every 30 seconds, oldest first, with longer
waits while the server cannot be reached. A point the server will never take (a clock set wrong, say) is set
aside through `onDropped` instead of blocking the rest. Asking for location, the foreground service and
battery policy stay in your app.

## Live updates

```kotlin
client.notifications.stream().collect { show(it.notification) }
client.events.stream(entityKind = "trip").collect { refresh(it.entityId) }
```

The flows reconnect by themselves, with a fresh token, and resume after the last item. Cancel the collector to
stop. They throw only for an answer that reconnecting cannot change. By default a server instance keeps 20
streams per caller open, and one more ends the oldest. Each collector opens its own, so collect once, or share
the flow with `shareIn`. A truck device has neither scope, so these are for signed-in people and service
accounts. A tablet has its own:

```kotlin
client.me.changesStream().collect { now ->
    if (now.trip != kept?.trip) readTrips()
    if (now.choices != kept?.choices || now.crew != kept?.crew || now.brand != kept?.brand) readMe()
    kept = now // Keep it with what was read, to compare after a restart.
}
client.me.reportHealth(TabletHealth(appVersion = "1.0.0", batteryPercent = Opt.Value(80), onPower = Opt.Value(true)))
```

Each item is a short version of every part of what a tablet shows (`TabletVersions` lists what to read for
each). Reconnecting sends them all again, so nothing is missed. A tablet has one such stream at a time: opening
another ends the first, so collect it once in the app, or share it with `shareIn`. Where a stream can't stay
open, ask `client.me.changes()`. Report health about every 5 minutes, and when power is connected or lost.

## Fields left out, and fields set to nothing

`Opt<T>` keeps "not said" apart from "none". A field left as `Opt.Absent` is not sent; `Opt.Value(x)` sets it;
`Opt.Value(null)` says there is none. `x.orAbsent()` is `Opt.Value(x)`, or `Opt.Absent` when `x` is null.
An `Opt` itself is never null: read one back with `orNull()`.

- In a PATCH every field is an `Opt`. One left out stays as it is, and null clears one that can be cleared.
- In every other body the optional fields that can be null are. When a record is created the server fills in
  some of those left out: an expense takes the driver's current trip and truck, a renewed policy keeps its old
  premium, and hours entered keep the earlier entry's `split`. Null stops that.

```kotlin
client.trips.update(tripId, TripPatch(truckId = Opt.Value(truckId), notes = Opt.Value(null)))
client.expenses.create(ExpenseCreate(category = "toll", amount = 18.5, paidBy = "driver", tripId = Opt.Value(null)))
```

`client.hos.available()` counts time the truck was parked without an answer, so don't ask the driver about it. When a
driver says it is wrong, send `parked.ifOffDuty.toEntry(driverId)` or `parked.ifOnDuty.toEntry(driverId)` to `client.hos.hours.create`.
`restBroken` is true when hours repeat an earlier rest's start although the driver drove since, and null from a
server that doesn't look for it.

For an optional field that is not an `Opt`, null just leaves it out.

A few bodies take one of two forms: a trailer to hook by `trailerId` or by `unitNumber`, a defect in an
inspection by `defectId` (known) or by `itemKey` and `description` (new). Their class has the fields of both,
and its text says which go together. Fill in one form, or the server answers 400.

To keep a body on the device until there is signal, write and read it with `OllieJson`, which keeps the two
apart. A `Json` of your own with `encodeDefaults = true` can't write one.

## Writes, idempotency and retries

Each write the server takes an `Idempotency-Key` on gets a fresh key per call, reused on the SDK's own
retries. To retry safely across app restarts or long losses of signal, make the key yourself, store it with
the pending action, and pass `RequestOptions(idempotencyKey = key)`. Position batches are safe to resend
as they are: the server ignores a point it already has for the same time.

A file read from a stream (a one-shot `RequestBody`) is sent once and never retried.

Calls are retried on network errors, 429 (Retry-After), 502, 503, 504 and 409 `idempotency-in-progress`, up
to 3 attempts with jittered backoff; reads always, writes only with a key or when safe to repeat. Set
`retry = RetryPolicy(...)` or `RetryPolicy.NONE` on the client or per call. A list that takes the
server too long answers 422 `list-too-slow`, which is not retried: ask for less, with a filter, a shorter time span, or
without `total` or `sort`.

## Errors

`OllieApiException` (`status`, `code` such as `insufficient_scope` or `not-found`, `title`, `detail`, `fields`),
`OllieNetworkException`, `OllieTimeoutException`, `OllieAuthException`; all extend `OllieException`.

In a closed company most calls answer 403 `company-closed`, and so does a tablet's unlock: then it is
`OllieAuthException.code`. Nothing was deleted, so keep what waits to be sent and try again later.

A company can switch off features it has no use for. Their writes answer 403 `feature-off`, which is not worth a
retry; reading what they hold still works. `client.me.get().features` lists those that are on:
`Operations.hosPlan.featureOn(me.features)` says whether to show a thing at all, and
`Operations.hosPlan.reach(me.scopes, me.scopePrefix, me.features)` whether the server would take it. Null, from an
older server, means everything is on.

Ask `featureOn` before offering a new inspection, not only `reach`: with inspections off the server still takes a
report or review that was signed before the switch, however late it is sent, and refuses one signed after. So keep
sending what waits. A check call's hours are left out while `hours_of_service` is off; the call counts.

## Building

```bash
./gradlew test        # unit tests against MockWebServer
./gradlew -p android-test connectedDebugAndroidTest   # the same tests on a device or emulator (Android 11+)
./gradlew publishToMavenLocal
```

Android is not a JVM, and the unit tests alone miss that: its regular expressions refuse some that Java takes.
`android-test/` is a build of its own, which needs an Android SDK (`ANDROID_HOME`). CI runs it on an emulator.
Names of tests can have spaces there, but no commas, apostrophes or parentheses.

Generated sources live in `sdk/src/main/kotlin/org/olliefms/sdk/generated/`; regenerate them from the repo
root with `npm run generate`, never by hand.
