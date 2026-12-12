# @olliefms/sdk

TypeScript client for the [OllieFMS](https://github.com/olliefms/olliefms-server) fleet management server.
ESM only, no runtime dependencies; runs on Node 20+, browsers, React Native, Deno, Bun and Workers.

```ts
import { createClient, clientCredentials, builtinIssuer } from "@olliefms/sdk";

const baseUrl = "https://fleet.example.com";
const client = createClient({
  baseUrl,
  auth: clientCredentials({
    issuer: builtinIssuer(baseUrl),
    clientId: "reports",
    clientSecret: process.env.SECRET!,
  }),
});

const load = await client.loads.get(loadId);
for await (const trip of client.trips.listAll({ status: "dispatched" })) {
  console.log(trip.id);
}
```

Every server operation is a method named after its operation id: `loads.list` is `client.loads.list()`,
`idp.users.create` is `client.idp.users.create()`. Path parameters come first, then the JSON body (writes)
or the query (reads), then options. Parameter and result types come from the server's OpenAPI document;
`Schema<"Load">` names any of its schemas.

## Signing in

`auth` takes a token provider, or a fixed token string.

| Who                                                           | Provider                                                                          |
| ------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| A service account (OAuth client_credentials)                  | `clientCredentials({ issuer, clientId, clientSecret, scope? })`                   |
| A user in a browser or mobile app (authorization code + PKCE) | `createAuthorizationRequest`, `exchangeAuthorizationCode`, then `refreshingToken` |
| A truck device                                                | `deviceCredential({ baseUrl, deviceId, secret })`                                 |
| A token you already have, from any identity provider          | `staticToken(token)` or just the string                                           |

`issuer` is `builtinIssuer(baseUrl)` (that is, `<baseUrl>/idp`) for the server's built-in authorization
server, or your external identity provider's issuer URL. Providers cache the token, renew it a minute before
it expires, and share one renewal between concurrent requests. When the server answers 401, the client drops
the token, gets a new one, and retries that request once.

A user sign-in, in outline:

```ts
const issuer = builtinIssuer(baseUrl);
const request = await createAuthorizationRequest({
  issuer,
  clientId: "dispatch-web",
  redirectUri: "https://app.example.com/callback",
  scope: "openid offline_access",
});
// Save request.state and request.codeVerifier, then send the user to request.url.

// On the callback, after checking that state matches:
const tokens = await exchangeAuthorizationCode({
  issuer,
  clientId: "dispatch-web",
  redirectUri: "https://app.example.com/callback",
  code,
  codeVerifier: saved.codeVerifier,
});
const client = createClient({
  baseUrl,
  auth: refreshingToken({ issuer, clientId: "dispatch-web", tokens, onTokens: (t) => store.save(t) }),
});
```

Token storage is the app's job: `onTokens` hands over each new token set, since refresh tokens may rotate.

## Lists

`list()` returns one page, `{ items, nextCursor }`. `listAll()` (and `<name>All()` for any other paged list)
returns an async iterator over every item and follows the cursor for you.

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
unlock). Configure with `retry: { maxAttempts, baseDelayMs, maxDelayMs }` on the client or per call, or
`retry: false`. Each attempt times out after `timeoutMs` (default 30 s); pass `signal` to cancel.

## Errors

| Error               | When                                                                                                                                                                                      |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `OllieApiError`     | The server answered with an error status. `status`, `code` (the problem type, such as `insufficient_scope`, `not-found`, `invalid-transition`), `title`, `detail`, `body`, `operationId`. |
| `OllieNetworkError` | No answer: DNS, connection, TLS. The original error is `cause`.                                                                                                                           |
| `OllieTimeoutError` | No answer within the timeout.                                                                                                                                                             |
| `OllieAuthError`    | A token could not be obtained or renewed.                                                                                                                                                 |

All extend `OllieError`.

## Documents

```ts
await client.documents.create({
  metadata: { type: "pod", links: [{ kind: "trip", id: tripId }] },
  pages: [await fs.openAsBlob("pod-1.jpg"), { data: bytes, filename: "pod-2.pdf" }],
});
const res = await client.documents.pageContent(documentId, 1); // a Response: stream or blob() it
```

## Calling an operation by id

`client.transport.call("loads.get", { path: { id } })` calls any operation by its id. `OPERATIONS` lists each
operation's method, path, required scopes and flags.

## Server compatibility

Each release states the server version it was generated from (see `spec/server.json` in the repository).
While the server is in alpha the SDK stays at 0.x, and a minor version may change method signatures when the
server's API changes.
