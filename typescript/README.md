# @olliefms/sdk

TypeScript client for the [OllieFMS](https://github.com/olliefms/olliefms-server) fleet management server.
ESM only, no runtime dependencies; runs on Node 22+, browsers, React Native, Deno, Bun and Workers.

```ts
import { createClient, clientCredentials } from "@olliefms/sdk";

const baseUrl = "https://fleet.example.com";
const client = createClient({
  baseUrl,
  auth: clientCredentials({
    server: baseUrl,
    clientId: "reports",
    clientSecret: process.env.SECRET!,
  }),
});

const load = await client.loads.get(loadId);
for await (const trip of client.trips.listAll({ status: ["dispatched", "in_transit"] })) {
  console.log(trip.id);
}
```

Every server operation is a method named after its operation id: `loads.list` is `client.loads.list()`,
`idp.users.create` is `client.idp.users.create()`. Path parameters come first, then the JSON body (writes)
or the query (reads), then options. Parameter and result types come from the server's OpenAPI document;
`Schema<"Load">` names any of its schemas.

A filter that takes several values takes a list. Leave it out for no filter: an empty list is refused (400).

## Signing in

`auth` takes a token provider, or a fixed token string.

| Who                                                           | Provider                                                                      |
| ------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| A service account (OAuth client_credentials)                  | `clientCredentials({ server, clientId, clientSecret, scope? })`               |
| A user in a browser or mobile app (authorization code + PKCE) | `createAuthorizationRequest`, `completeAuthorization`, then `refreshingToken` |
| A truck device                                                | `deviceCredential({ baseUrl, deviceId, secret })`                             |
| A token you already have, from any identity provider          | `staticToken(token)` or just the string                                       |

`server` is the OllieFMS server's base URL. The SDK asks it who signs its users in (the built-in
authorization server or an external identity provider) and which resource to name. To skip that, pass
`{ issuer, resource }` instead. Providers cache the token, renew it a minute before it expires, and share one
renewal between concurrent requests. When the server answers 401, the client drops the token, gets a new one,
and retries that request once.

A truck device gets its id and secret from `devices.enrol`, or by pairing: the office shows the code or the link
(as a QR code) from `devices.createPairingCode`, and the tablet trades the code for them with `devices.pair`, on a
client without `auth`. Both answers show a secret or a code once, so neither call is retried.

A user sign-in in a browser app, registered on the server as a public client:

```ts
const app = { server: baseUrl, clientId: "dispatch-web" };

// Sign in:
const request = await createAuthorizationRequest({ ...app, redirectUri: `${location.origin}/callback` });
sessionStorage.setItem("signin", JSON.stringify(request));
location.assign(request.url);

// On /callback:
const request = JSON.parse(sessionStorage.getItem("signin")!);
store.set(await completeAuthorization({ ...app, request, callbackUrl: location.href }));

// From then on:
const client = createClient({ baseUrl, auth: refreshingToken({ ...app, store }) });

// Sign out:
const next = await signOut({ ...app, store, postLogoutRedirectUri: `${location.origin}/` });
location.assign(next ?? "/");
```

`store` is yours: anything with `get()`, `set(tokens)` and `clear()`. A refresh token works once, and using it twice
ends the whole sign-in, so tabs that share a sign-in must share the store (localStorage, IndexedDB). The SDK
reads it for every request, so clearing it signs every tab out, and takes a browser-wide lock while it renews.
`memoryTokenStore()` keeps tokens for the page's life only. `signOut` clears the store first, and throws if the
server then cannot be reached. The redirect URIs must match the client's registration exactly, slash included. When the sign-in is over, calls throw `OllieAuthError` with `signedOut`
true: send the user to sign in again.

The app's origin must be listed in the server's `CORS_ORIGINS` when it is not the server's own. Signing in
needs https, or localhost.

## What the user may do

```ts
const me = await client.me.get();
can(me, "loads.update"); // hide the button when false
reach(me, "loads.list"); // "all", "own" (only their records), or "none"
featureOn(me, "ifta.returns.get"); // false: the company switched fuel tax off, so leave its page out
```

A company can switch off features it has no use for. What they hold can still be read, but the server refuses their
writes (403 `feature-off`, not worth a retry), so `can` and `reach` say no to those, except the ones that take something
back, such as voiding an invoice. `OPERATIONS[id].feature` and `.takenWhileOff` say which is which.

A few writes are taken only in part while a feature is off, so ask `featureOn` too before you offer them: inspection
reports and reviews (those signed before the switch), and a customer's or invoice's factoring (only taking the factor
off). Fields that belong to another feature can be refused as well: a terminal's pay schedule without `driver_pay`, a
scale ticket's fee without `expenses`. A check call's hours are left out without `hours_of_service`.

The server decides every request; this only shapes what you show. `SCOPES` lists every scope,
including the `instance:` ones, which are meant only for a server operator's service account. Leave `scope` out when
signing a user in: the SDK then asks for what the server offers its users.

## Live updates

```ts
const stop = new AbortController();
const live = client.events.stream({ entityKind: "trip" }, { signal: stop.signal, onStatus: showIndicator });
for await (const event of live) {
  refresh(event.entityId); // { id, type, entityKind, entityId, payload, … }
}
```

`client.notifications.stream()` does the same for the signed-in user's notifications. A stream reconnects by
itself, with a fresh token, and resumes after the last item, so nothing is missed or repeated once the server
has said where the stream starts. Keep the last item's `id` and pass it as `lastEventId` to resume after a
restart. It ends when you leave the loop or abort, and throws only for an answer that reconnecting cannot
change, such as a lost scope. By default a server instance keeps 20 streams per user open, and one more ends the
oldest. Past the limit all of them keep being ended and connecting again, so share one between a page's parts.
An older server refuses one more instead, and the stream waits and tries again. React Native's own `fetch`
cannot stream; pass one that can.

A truck device has `client.me.changesStream()` instead. Each item is a set of short versions, one for each part
of what a tablet shows. Compare them with the ones you kept and read again the parts that differ. Reconnecting
sends them all again. A tablet has one such stream at a time: opening another ends the first.

## Lists

`list()` returns one page, `{ items, nextCursor }`. `listAll()` (and `<name>All()` for any other paged list)
returns an async iterator over every item and follows the cursor for you.

To show pages by number, ask for one by `offset` and for the `total`, which most lists can give:

```ts
const { items, total } = await client.trucks.list({ limit: 50, offset: 50 * (page - 1), total: "true" });
```

`total` is left out by a list that can't count (events, positions, facility tips, an account's ledger, suggested
bank matches) and by an older server. Both ignore `offset` too and answer their first page, so offer page numbers
only when `total` came. Counting takes time on a long list: while the filters stay the same, keep the total you have.

Thirteen lists (trucks, trailers, drivers, customers, facilities, loads, trips, invoices, settlements, documents, inspections,
carrier statements and their loads) take `sort`: a field's name, or with `-` in front the other way round, as in `listAll({ sort: "-unitNumber" })`. It
replaces `order`. `list()` answers it as `sort`; an older server, which doesn't sort, leaves that out, and
`listAll()` can't tell you so. A field the caller isn't shown is refused (403).

## Writes, idempotency and retries

Every write that the server accepts an `Idempotency-Key` on gets a fresh key per call, and the SDK reuses it
on its own retries, so a retried create never creates twice. To retry safely across app restarts (a phone
that lost signal, say), make the key yourself, store it with the pending action, and pass it:

```ts
await client.checkCalls.create(tripId, body, { idempotencyKey: pending.key });
```

Requests are retried on network errors, 429 (honouring `Retry-After`), 502, 503 and 504, and on 409
`idempotency-in-progress`, up to 3 attempts with jittered backoff. Reads are always retried; writes only
when they carry an idempotency key or the server documents them as safe to repeat (position batches, device
unlock, marking notifications read, health reports, confirming a trip change, sending a v2 export, agent links). Configure with `retry: { maxAttempts, baseDelayMs, maxDelayMs }` on the client or per call, or
`retry: false`. A `Retry-After` longer than `maxDelayMs` is not waited out: the error's `retryAfterMs` says how
long. Each attempt times out after `timeoutMs` (default 30 s, 5 minutes for an upload); pass `signal` to cancel.

A list that takes the server too long answers 422 `list-too-slow`, which is not retried: ask for less, with a filter,
a shorter time span, or without `total` or `sort`.

## Errors

| Error               | When                                                                                                                                                                                                                                                     |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `OllieApiError`     | The server answered with an error status. `status`, `code` (the problem type, such as `insufficient_scope`, `not-found`, `invalid-transition`), `title`, `detail`, `fields` (which inputs were refused, and why), `retryAfterMs`, `body`, `operationId`. |
| `OllieNetworkError` | No answer: DNS, connection, TLS. The original error is `cause`.                                                                                                                                                                                          |
| `OllieTimeoutError` | No answer within the timeout.                                                                                                                                                                                                                            |
| `OllieAuthError`    | A token could not be obtained or renewed. `signedOut` says only signing in again helps; `code` says why, such as `company-closed` for a truck device.                                                                                                    |

All extend `OllieError`.

## Documents

```ts
await client.documents.create({
  metadata: { type: "pod", links: [{ kind: "trip", id: tripId }] },
  pages: [await fs.openAsBlob("pod-1.jpg"), { data: bytes, filename: "pod-2.pdf" }],
});
const res = await client.documents.pageContent(documentId, 1); // a Response: stream or blob() it
downloadName(res); // the file name the server gave it
```

## Taking a company's records out

```ts
const { records, files } = await client.export.get(); // needs company:export, which owners have
// Each download is a Response with a ZIP that can be large: stream it, and finish one before the next.
await save(records.filename, await client.export.records());
for (const { url, filename } of files) {
  const { from = "", through = "" } = Object.fromEntries(new URL(url, baseUrl).searchParams);
  await save(filename, await client.export.files({ from, through }));
}
```

It works in a closed company too, where most other calls answer 403 `company-closed`. Nothing was deleted, so
keep what waits to be sent. `client.me.get()` says whether the `company` is closed and, to those who may export,
from when its records may be deleted for good (`company.closing.deletion`).

## Bringing a company's records in from OllieFMS v2

The server's `olliefms-v2-export` tool writes the export and can send it by itself. To do it from your own program,
as an owner or a service account with `company:import`:

```ts
const { upload } = await client.v2Import.start(manifest); // again after a break: it goes on where it stopped
for (const sha256 of upload?.missing ?? [])
  await client.v2Import.sendPart(sha256, {
    data: await bytesOf(sha256),
    contentType: "application/octet-stream",
  });

let trial = await client.v2Import.try({ payFrom: null }); // does it all, saves nothing
while (trial.status === "queued" || trial.status === "running") {
  await new Promise((resolve) => setTimeout(resolve, 2000));
  trial = await client.v2Import.getRun(trial.id);
}
if (trial.status === "failed") throw new Error(trial.failure?.detail);
const report = await client.v2Import.getReport(trial.id);
```

`missing` names at most 1,000 parts, so read `v2Import.get()` and go on until `upload.complete`. Show a person the
report and let them choose `payFrom`, which old driver pay is still owed. Try again with their choice, then
`client.v2Import.import(trial.id)` carries out exactly that trial run and is followed the same way. It can't be undone.

## Receiving webhooks

```ts
// Any framework: the raw body, before JSON parsing.
const hook = await verifyWebhook({ secret, headers: request.headers, body: await request.text() });
if (hook.type !== "webhook.ping") handle(hook.id, hook.type, hook.data);
```

In Express, use `express.raw({ type: "application/json" })` and pass `req.headers` and `req.body`. It throws
`OllieWebhookError` for a bad signature or an old call: answer 401. While rotating, pass both secrets. A
delivery can come more than once: skip an `id` you have handled.

## Calling an operation by id

`client.transport.call("loads.get", { path: { id } })` calls any operation by its id. `OPERATIONS` lists each
operation's method, path, required scopes and flags.

## Server compatibility

Each release states the server version it was generated from (see `spec/server.json` in the repository).
While the server is in alpha the SDK stays at 0.x, and a minor version may change method signatures when the
server's API changes.
