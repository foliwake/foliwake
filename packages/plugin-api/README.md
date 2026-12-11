# @foliwake/plugin-api

The Foliwake plugin interface as TypeScript declarations, and nothing else: no runtime code, no dependencies.
Today it describes one kind of plugin, the **content source**: a package that reads pages and images from an
upstream (a Git repository, Google Docs, a CMS) and hands them to the engine as Foliwake Markdown.

Private workspace package (not published). Apache-2.0.

**Start here:** [docs/writing-a-source-plugin.md](docs/writing-a-source-plugin.md) and the runnable
[examples/minimal-source-plugin.ts](examples/minimal-source-plugin.ts). The rules behind every type are in the
contract, [docs/contracts/content-source-plugins.md](../../docs/contracts/content-source-plugins.md).

## How a plugin uses it

```ts
import type { PluginDescriptor, SourcePlugin, SourceSession } from '@foliwake/plugin-api';
```

Import types only (`import type`): the package's modules are empty, it has no code to run. The engine re-exports
every type from `foliwake/plugin-api`, together with the runtime values a plugin may import from there:
`PLUGIN_API_VERSION`, `DEFAULT_RATE_LIMIT_BACKOFF_MS` and `MAX_REPORTED_RETRY_AFTER_MS`. Plugins written before this
package keep importing `foliwake/plugin-api` unchanged.

## Layout

| File | What |
|---|---|
| `src/index.ts` | every exported type, grouped by concern |
| `src/source/descriptor.ts`, `schema.ts` | what a plugin declares about itself, and its settings form |
| `src/source/plugin.ts`, `session.ts` | the plugin object, the session context and the session methods |
| `src/source/operation.ts`, `fetch.ts` | what every operation receives: limits, approved HTTP, rate-limit reports |
| `src/source/scan.ts` | scanning and listing items |
| `src/source/page.ts`, `locations.ts`, `site.ts`, `blocks.ts` | reading pages and media, and what a page is for |
| `src/source/diagnostics.ts` | error codes and diagnostics |
| `src/source/view.ts` | optional: reading one item without a scan (an author's view) |
| `src/source/repository.ts`, `item-cache.ts` | optional engine capabilities: Git acquisition and the item cache |

Other plugin kinds get a folder of their own next to `src/source/`.

## Checks

It is built like the engine's other library packages (`pnpm build`, `LIBRARY_PACKAGES` in
`src/bootstrap/stamp.js`): declarations and empty modules in `dist/`. The engine depends on it, so an installed
engine has the types too.

`pnpm typecheck` checks the package and the example with strict settings (`noUncheckedIndexedAccess`,
`exactOptionalPropertyTypes`, `skipLibCheck` off). `test/packages/plugin-api-example.test.js` compiles the example
and runs the engine's conformance kit (`foliwake/conformance`) against it.
