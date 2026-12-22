# OllieFMS SDKs

Client libraries for [olliefms-server](https://github.com/olliefms/olliefms-server), generated from the
server's OpenAPI document and wrapped in a small hand-written layer.

| Language                                             | Directory                    | Package            | Status           |
| ---------------------------------------------------- | ---------------------------- | ------------------ | ---------------- |
| TypeScript (Node, browsers, React Native, Deno, Bun) | [`typescript/`](typescript/) | `@olliefms/sdk`    | 0.x, unpublished |
| Kotlin (Android, JVM)                                | [`kotlin/`](kotlin/)         | `org.olliefms:sdk` | 0.x, unpublished |

All SDKs in this repo are built from one pinned server version, recorded in
[`spec/server.json`](spec/server.json), with that version's `openapi.json` vendored beside it.

## Layout

```
spec/            pinned server version and its openapi.json
codegen/         reads the spec into an operation table and generates each language's code
typescript/      the TypeScript SDK (src/generated is generated; everything else is hand-written)
kotlin/          the Kotlin SDK (sdk/src/main/kotlin/.../generated is generated)
integration/     both SDKs driven against a real server
```

## Keeping up with the server

```bash
npm install
npm run sync                     # pin the server's main branch
npm run sync -- v3.0.0-alpha.2   # or a release tag, or a full commit sha
```

`sync` downloads that commit's `openapi.json`, records the pin, and regenerates every SDK. Review the diff
under `typescript/src/generated/` and `kotlin/sdk/src/main/kotlin/org/olliefms/sdk/generated/`: it shows exactly how the API changed. Then run the checks:

```bash
npm run lint && npm run typecheck && npm test
(cd kotlin && ./gradlew test)
```

CI fails when generated code does not match the vendored spec (`npm run check:generated`), so the spec and
the code are always committed together.

`.github/workflows/server-drift.yml` does the same once a day against the server's main branch and opens a
pull request when the API changed. It needs "Allow GitHub Actions to create and approve pull requests" in the
repository's settings (Actions, General).

### Against a real server

CI builds the pinned server, starts it with an empty database, and signs in, reads, writes, uploads and
streams with both SDKs. The same here, with Docker:

```bash
export SERVER_COMMIT=$(node -p "require('./spec/server.json').commit")
docker compose -f integration/compose.yml up --build --wait
npm run test:integration
(cd kotlin && OLLIE_STATE=$PWD/../integration/.state.json ./gradlew test --tests '*IntegrationTest')
docker compose -f integration/compose.yml down
```

What the generator reads from each operation: its `operationId` (which becomes the method name, so
`loads.list` is `client.loads.list()`), path and query parameters, JSON or multipart body, response kind
(JSON, empty, file, or event stream), `x-required-scopes`, whether it accepts `Idempotency-Key`, and whether
it is a cursor-paged list.

Publishing is described in [RELEASING.md](RELEASING.md).

## License

Apache-2.0. The server itself is AGPL-3.0; these client libraries are licensed separately so that
applications and integrations can use them without taking on the server's license.
