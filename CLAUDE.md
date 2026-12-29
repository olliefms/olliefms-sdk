# olliefms-sdk: agent notes

- Client SDKs for olliefms/olliefms-server. Read README.md first.
- Never edit `typescript/src/generated/`, `kotlin/sdk/src/main/kotlin/org/olliefms/sdk/generated/` or `spec/` by hand: change the server, then `npm run sync`, or change
  `codegen/` and run `npm run generate`. Commit spec and generated code together.
- Language-neutral parsing of the spec lives in `codegen/spec.ts`; each language gets its own emitter.
- Behaviour the spec does not state in machine-readable form (replay-safe writes, multipart parts) is listed in
  `codegen/spec.ts`. Prefer fixing the server's OpenAPI over adding to those lists.
- An operation id that is also a group of others (`me` beside `me.update`) fails generation: rename it in the server.
- A mocked test proves little about the server: anything that signs in, uploads or streams gets a check in
  `integration/` too (README, "Against a real server").
- Before a PR: `npm run lint && npm run typecheck && npm test && npm run check:generated`, and `./gradlew test` in `kotlin/`.
- Names of Kotlin unit tests also run on Android: letters, digits, spaces, `-` and `_` only (a comma fails the build).
- Kotlin builds resolve from repo1.maven.org (settings.gradle.kts): repo.maven.apache.org rate-limits the cloud sandbox.
- GitHub's CodeQL scan builds `kotlin/` itself, on the runner's newest Java: keep the Gradle wrapper at a version that
  runs on it, or the scan fails (Unsupported class file major version). But below 9.6 while `android-test/` has Android
  Gradle plugin 8.x, which fails from there on.
- The SDK has no runtime dependencies. Use only fetch, Streams, WebCrypto, FormData and Blob.
