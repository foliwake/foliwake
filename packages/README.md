# Packages

| Package | Published | What |
|---|---|---|
| `@foliwake/versioned-repository`, `@foliwake/release-formats`, `@foliwake/origin`, `@foliwake/worker-origin` | no | engine libraries |
| `@foliwake/plugin-api` | no | the plugin interface, types only ([guide][plugin-guide]) |
| `@foliwake/indexed-file` | no | the indexed file `.fwix`, format 2: writer, strict reader, whole check ([spec](../docs/contracts/indexed-file.md)) |
| `@foliwake/tabular-core` | no | the dataset document and public-projection policy of tabular data; models and collections of structured content ([README](tabular-core/README.md)) |

## The app packages come from npm

The app packages `@foliwake/blocks-contract`, `@foliwake/server`, `@foliwake/client`, `@foliwake/react` and
`@foliwake/next` live in the public repository [foliwake/foliwake-js](https://github.com/foliwake/foliwake-js),
which builds, tests and publishes them to npm. Their package tests, API reference and changelogs are there; the
public docs are the SDK site, https://sdk.foliwake.org.

This engine installs them from npm like any app, pinned exactly (`package.json`, `examples/next-app/package.json`):
the engine reads `foliwake.remote.json` with `@foliwake/server/config`, and the example app uses `@foliwake/next`.
To move to a new version, change the pins together and run `pnpm install`.

The cross tests that check this engine against the installed version stay here:

- `test/packages/next-app.test.js`: the Next production build of `examples/next-app` against a real origin.
- `test/packages/server-csp-constants.test.js`: the engine constants copied into `@foliwake/server`.
- `test/publish/worker-delivery-shared.test.js`: service tokens signed by `@foliwake/server`, checked by the origin.

[plugin-guide]: plugin-api/docs/writing-a-source-plugin.md
