# Writing a content-source plugin

A content-source plugin reads pages (and, if it can, images) from one upstream and gives them to the engine as
Foliwake Markdown. The engine does everything else: it checks the settings, calls the plugin, validates every value
the plugin returns, stores snapshots, compiles pages and publishes them. This guide walks through
[examples/minimal-source-plugin.ts](../examples/minimal-source-plugin.ts), a complete plugin that serves the pages of
one JSON file. The normative rules are in the
[content-source plugin contract](../../../docs/contracts/content-source-plugins.md).

## 1. The package

A plugin is a Node.js ES module package. Its entry point (the `.` export in `package.json`) exports two names:

- `descriptor`: a `PluginDescriptor`;
- `createPlugin()`: returns a `SourcePlugin`.

Write it in TypeScript against this package's types, compile it to JavaScript, and point the export at the compiled
file. Import types only:

```ts
import type { PageResult, PluginDescriptor, SourcePlugin, SourceSession } from '@foliwake/plugin-api';
```

The engine loads the package from its plugin list (`foliwake.plugins.json`, contract §2.1). There is no code in the
engine that names your plugin.

## 2. The descriptor

The descriptor says who the plugin is and what it can do, without running it:

- `id` and `displayName`; `apiVersion: 1`; `normalizationVersion`, which you change whenever the same upstream
  would give different Markdown;
- `configSchema`: the settings form, made of the declarative fields in `src/source/schema.ts`. The engine renders the
  form and refuses settings that do not match before your code sees them. The example has one setting, a
  `server-path`, which the engine resolves against the configuration file's folder;
- `credentialSchema`: the names of secrets the plugin needs. Settings never hold secrets;
- `capabilities`: whether a scan reads one fixed revision (`immutable-revision`) or whatever is current
  (`observed-current`), whether it has media, and the kinds of origin its pages report.

## 3. The plugin and its sessions

`validateConfig(settings)` is pure: no I/O, no secrets in its answer. `create(settings, ctx)` must not touch the
network either; it returns a `SourceSession` for one configured source. `ctx` carries the source ID, the resolved
credentials it declared, a logger that redacts secrets, and optional engine capabilities (`requestRepository` for
Git, `openItemCache`, `registerSecret`). A capability may be absent on an older engine: fail with
`SOURCE_UNSUPPORTED` rather than work around it.

## 4. Scanning, listing, reading

Every session method receives an `OperationContext`: a cancellation signal and deadline, the job's limits, a private
scratch directory and `fetch`, the engine's approved HTTP. Use `op.fetch` for every request; never open connections
yourself.

1. `beginScan` pins what this scan reads and returns a `ScanHandle`. With `immutable-revision`, every later read of
   the scan must come from that revision: the example keeps the file it read under the scan ID.
2. `listItems` returns the items in batches (`next` is the cursor of the next batch; `complete: true` on the last).
3. `readPage` returns a `ready` page, `missing` when the item is gone, or `error`. A ready page is Foliwake Markdown
   whose front-matter `id` is exactly the `pageId` the engine sent, with a location map that says where its lines
   come from and the media it references.
4. `readMedia` returns the bytes behind a media handle. The example has no media and answers `SOURCE_UNSUPPORTED`.
5. `checkConnection` answers whether the source can be read now; `close` releases what the session holds.

Diagnostics (`SourceDiagnostic`) are safe to show: no secrets and no raw provider responses.

## 5. Testing it

The engine's conformance kit drives a plugin package exactly as a deployment would and checks the contract:

```js
import { loadPluginPackage, runConformance } from 'foliwake/conformance';

const plugin = await loadPluginPackage('/path/to/your/package');
runConformance({ plugin, fixtures: { setup: async (dir) => ({ source: { id: 'pages', owns: ['/'], settings } }) } });
```

`fixtures.setup` creates a fresh upstream with at least two items. Optional hooks (`change`, `makeEmpty`,
`makeUnavailable`, `rename`, `breakMedia`) turn on the matching cases. The repository runs the kit against this
example in `test/packages/plugin-api-example.test.js`.
