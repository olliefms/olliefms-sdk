# Releasing

Nothing is published yet. Both packages need an account that belongs to the project's owner.

## npm: `@olliefms/sdk`

Once, on npmjs.com:

1. Create the `olliefms` organization (free for public packages).
2. Publish the first version by hand, since a trusted publisher can only be set on a package that exists:
   `npm login`, then `npm publish -w @olliefms/sdk --access public`.
3. In the package's settings, add a trusted publisher: GitHub Actions, repository `olliefms/olliefms-sdk`,
   workflow `release-npm.yml`, environment `npm`. No token is stored anywhere.
4. On GitHub, give the `npm` environment a required reviewer (Settings, Environments). Without one, anyone who
   can push a tag can publish.

Then, for each release: set the version in `typescript/package.json`, merge, and push the tag
`typescript-v<version>`. `release-npm.yml` checks, builds and publishes it.

## Maven Central: `org.olliefms:sdk`

Needs the `org.olliefms` namespace verified on central.sonatype.com (a DNS record on olliefms.org), a
publishing token, and a signing key. The workflow is written when those exist. Until then:
`cd kotlin && ./gradlew publishToMavenLocal`.

## Versions

Each SDK has its own semver version and stays at 0.x while the server is in alpha: a minor version may change
method signatures when the server's API does. `spec/server.json` names the server commit a release was
generated from and tested against.
