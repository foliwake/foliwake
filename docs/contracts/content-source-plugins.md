# Content-source plugins — contract v1

Status: **contract v1, implemented by the engine.** Read with [content/components](content-components.md) and [releases/delivery](releases-delivery.md).

## 1. Boundary

A content-source plugin acquires and normalizes authoring content. Foliwake validates, snapshots, previews and publishes it. Website components and CDN/storage adapters are separate extension points.

```text
Local Markdown / Git Markdown / Google Docs / community plugin
                              ↓
              normalized page documents + original media
                              ↓
       Foliwake validation → private immutable snapshot
                              ↓
       explicit preview → explicit publication → delivery
```

| Plugin owns | Foliwake owns |
|---|---|
| Source-specific connection and read-only authentication | Site/source configuration, credential references and admin access |
| Bounded discovery and stable native document identity | Durable native-ID → page-ID mapping, URL ownership and collisions |
| Reading revisions, source formatting and original media | Snapshot completeness, byte digests, retention and recovery |
| Conversion to the common page format and origin locations | Component schemas, sanitization, media limits and HTML generation |
| Source-specific diagnostics and retry hints | Sync scheduling, conditional selection, preview/live refs, rollback and cache invalidation |

Plugins never decide to publish, unpublish, promote frontend code or purge caches. They receive no publisher, publication-store client or state database through this interface. Source deletion is an observation, not an instruction to remove a live page. Visitor delivery never invokes a plugin.

## 2. Installation, registration and trust

V1 uses server-installed packages with compiled Node ESM entry points and an explicitly configured, deployment-owned allowlist/registry. Bundled local Markdown implements the same contract. A community package exports one descriptor and one factory; the package layout and exported TypeScript names are part of the versioned `foliwake/plugin-api` declarations.

The declarations live in the workspace package `@foliwake/plugin-api` (`packages/plugin-api`), which holds types
only: one file per concern under `src/source/`, a guide in `docs/writing-a-source-plugin.md` and a minimal plugin
in `examples/`. `foliwake/plugin-api` re-exports every type, with the runtime values `PLUGIN_API_VERSION`,
`DEFAULT_RATE_LIMIT_BACKOFF_MS` and `MAX_REPORTED_RETRY_AFTER_MS`.

- Registration pins a package version through the deployment lockfile and records its plugin ID, package version, API major and normalization version. Duplicate plugin IDs, unresolvable or incompatible packages are registry problems: the affected plugin IDs are unavailable and cannot activate a source; nothing else is affected (a broken or uninstalled plugin never stops startup, delivery or unrelated sites).
- Loading the site configuration never imports a plugin package. Only commands that use plugins (sync, `page check`, `source list`, `source plugins`, a dashboard save of that site) load the registry; `serve`, `rollback` and visitor delivery never do.
- A site references a registered plugin ID, never an arbitrary package URL, executable, import path or upload. The dashboard cannot install packages or execute plugin-provided browser code. Installation and upgrades are operator deployment actions requiring restart in v1.
- `apiVersion: 1` denotes this interface, not the site's HTML contract. Breaking changes require a new API major. Additive optional capabilities remain backward compatible. A normalization-version change invalidates reuse of prior normalized output; it never changes already published content automatically.
- `ctx.fetch` and the approved HTTP policy are **not a sandbox**: plugins run in-process and could bypass them (e.g. by importing `node:http`). The network policy holds only for trusted, reviewed plugins; install nothing else.
- *Git transport:* **this build has no engine Git egress transport.** A Git plugin finds the capability absent and fails closed with `SOURCE_UNSUPPORTED` (§4.1 MUST 4) on every platform; local Markdown, the dashboard and every other source are unaffected.
- Plugins are **trusted server code**, running with the Node process's privileges. The interface limits supported operations; it is not a security sandbox. Install only reviewed packages. Process isolation and an extension marketplace are outside v1.
- Plugin installation, activation, configuration, connection checks and successful sync are distinct facts. An installed package is not evidence that credentials or source access work.

### 2.1 Deployment registry `foliwake.plugins.json`

**Which file.** `FOLIWAKE_PLUGINS=<path>` names an *explicit* registry file; it must exist. Without it the engine reads its *default* file, `foliwake.plugins.json` next to the engine's own `package.json` (a checkout root, `/app` in the Docker image, `node_modules/foliwake/` in a tarball install). A missing default file means bundled plugins only. **An explicit file replaces the default list**: a shipped connector it does not name is not loaded and is reported as **disabled by configuration** (never as planned).

**Format.** `{"version": 1, "plugins": [<entry>, …]}`; unknown top-level keys are problems. Each entry is exactly one of:

| Entry | Meaning | Resolved from |
|---|---|---|
| `{"shipped": "drupal" \| "git-markdown" \| "google-docs" \| "google-drive-markdown"}` | Deliberately selects a connector **shipped with the engine** (`plugins/<id>`, the engine's workspace dependency `@foliwake/<id>`). | The **engine's** installation (Node `node_modules` lookup from the engine directory), wherever the registry file lives — e.g. a file mounted at `/site` in Docker, or a folder outside the checkout. |
| `{"package": "<npm package name>"}` | A package the deployment installed (a custom plugin such as a source of your own, or a pinned/forked version of a shipped connector). | Node `node_modules` lookup from the **registry file's directory** upwards, so the deployment's lockfile pins it. |

Both forms accept an optional `"limits": {"maxDownloadBytes"?: bytes, "maxDiskBytes"?: bytes}` (positive whole numbers; precedence in §4.1). The bundled `local-markdown` is always registered (`bundled: true`) and never listed.

The engine's default file uses the shipped form for every shipped connector except the opt-in ones (`OPT_IN_CONNECTORS`, empty since 2026-11-17 when `google-drive-markdown` was turned on by default), so a checkout, the Docker image and a tarball install use one mechanism:

```json
{ "version": 1, "plugins": [{ "shipped": "drupal" }, { "shipped": "git-markdown" }, { "shipped": "google-docs" }] }
```

Examples of explicit files:

```json
{ "version": 1, "plugins": [] }
```
Only `local-markdown`; Drupal, Git Markdown and Google Docs are disabled by configuration (shipped, not selected).

```json
{ "version": 1, "plugins": [
  { "shipped": "drupal", "limits": { "maxDownloadBytes": 104857600 } },
  { "shipped": "google-docs" },
  { "package": "@acme/example-source" }
] }
```
Two shipped connectors with a limit on Drupal, Git Markdown disabled by omission, plus a custom package installed next to this file (`npm install @acme/example-source` in its directory).

```json
{ "version": 1, "plugins": [{ "package": "@foliwake/drupal" }] }
```
A pinned or forked Drupal connector installed next to this file overrides the shipped one; the shipped copy is not used.

**Failure semantics (no silent substitution).**
- A `package` entry **never falls back** to a shipped copy. If it cannot be resolved, the problem names the package, the directory searched and the fix (install it next to the file, or remove the entry; for a `@foliwake/*` name it also suggests `{"shipped": …}`). If it resolves but cannot be loaded (import error, missing exports, invalid descriptor, `apiVersion` ≠ 1), the problem names the package directory.
- A `shipped` entry is resolved only from the engine. If the engine's copy is missing, cannot be imported (for example a missing dependency), registers another plugin ID or is built for another plugin API, the problem gives that error and the remedy: reinstall the engine's dependencies (`pnpm install --frozen-lockfile` in a checkout, or rebuild the image), fix the package, or remove the entry. The connector's ID is then **unavailable** with that problem as its reason, never planned or disabled.
- A `package` entry for a shipped connector's package name (`@foliwake/<id>`) that fails names that ID too, so a source using `<id>` shows the package's problem.
- An unreadable or invalid registry file selects nothing: the problem names the file, and every shipped connector is unavailable with that problem (not disabled).
- Refused entries: both `"shipped"` and `"package"`; an unknown shipped ID (the problem lists the shipped IDs); any other key; a malformed package name or `limits`.
- The same plugin ID twice (two shipped entries, or a shipped entry plus a package with that ID, or two packages): **neither** is used. A package can never shadow a bundled plugin.
- Every problem affects only its own plugin ID (`SOURCE_PLUGIN_UNAVAILABLE`, or `SOURCE_API_INCOMPATIBLE`); all other plugins load. `foliwake source plugins` exits 1 when there are problems.

**Origin.** `foliwake source plugins --json` and the dashboard's `GET /api/plugins` report, per installed plugin, `origin`: `bundled` (local-markdown), `shipped` (a `{"shipped": …}` entry) or `package` (a `{"package": …}` entry), next to `package`, `packageVersion` and the unchanged `bundled` flag. Unavailable entries carry the `origin` of the entry that failed (null for a file-level problem); disabled entries are always `shipped`.

**States.** Every catalog ID is in exactly one state:

| State | When | Reason shown | Can back a source |
|---|---|---|---|
| `installed` | Registered: bundled, or a `shipped` / `package` entry that loaded. | — | yes |
| `unavailable` | A registry problem names the ID or package: a shipped connector that fails to load, a missing or broken package, an incompatible API, a duplicate ID, an unusable registry file. | The problem itself, with its remedy. Dashboard badge "Unavailable". | no |
| `disabled` | A shipped connector (`drupal`, `git-markdown`, `google-docs`) the registry file does not select (or there is no registry file). | "Disabled by configuration": shipped with this engine but not selected in `<file>`; to enable it, add `{"shipped": "<id>"}` to its `"plugins"` list and restart. | no |
| `planned` | A provider nobody ships yet (Notion, WordPress, AEM, …; the shipped connectors are never planned). | "Not available yet" and what the connector would need. | no |

Where they appear: `foliwake source plugins`, whose `reason` and problem texts are fixed by what failed, the original going to stderr with `--debug` (text sections "Unavailable", "Disabled by configuration", "Planned"; `--json` arrays `plugins` (installed), `unavailable`, `disabled`, `planned`, `problems`); `GET /api/plugins` (`plugins` holds `installed`, `unavailable` and `disabled` entries, `planned` the catalog); a source's plugin state (`states.plugin` in the dashboard, `site status` in `foliwake source list --json`) and its reason; the dashboard's plugin catalog and source picker (disabled and unavailable options cannot be chosen). A new source naming a non-installed ID is refused with `SOURCE_PLUGIN_UNAVAILABLE` and the reason.

**Tarball installation (EXPERIMENTAL, not a supported method).** The engine tarball depends on `@foliwake/drupal`, `@foliwake/git-markdown`, `@foliwake/google-docs` and `@foliwake/google-drive-markdown` (which itself depends on `@foliwake/google-docs`), none of which is published. A tarball deployment therefore needs all **five** tarballs, each made with `pnpm pack` (it rewrites `workspace:*` to the versions; `npm pack` leaves the literal and the tarball cannot be installed), and, with pnpm, `pnpm.overrides` that map the five names to the tarball files (npm needs no overrides when all five tarballs are installed together). Installing the engine tarball alone fails (`E404 @foliwake/drupal`). Do not publish to or install these names from a public registry until they are reserved (dependency-confusion risk).

## 3. Descriptor and configuration

Each descriptor declares:

| Field | Meaning |
|---|---|
| `id`, `displayName`, `packageVersion` | Stable machine ID, operator-facing name and installed package version |
| `apiVersion`, `normalizationVersion` | Compatibility and normalized-output identity |
| `configSchema`, `credentialSchema` | Bounded declarative settings and environment-variable reference fields |
| `capabilities` | `readMode: immutable-revision | observed-current`, media support and origin-location kinds; optional `tables` *(2026-12-21)*: the session reads Sheet tabs with `readTable` |
| `help` | Static documentation links and supported/unsupported authoring conventions |

The contract defines one supported schema vocabulary: object, string, boolean, integer, enum, bounded arrays, required fields, lengths/ranges and descriptions, and a string `default` (2026-12-05: the value a settings form starts with, for example a Git branch `main`; it must itself be a valid value, and the engine never fills it in: a required field stays required); reject unknown configuration fields. The dashboard shows a configuration's required fields first and its optional ones (and an optional group's fields) under a disclosure; an optional group's required fields are required only once the group is used. Use a JSON-Schema-compatible subset with engine-owned validation and plain form rendering, not plugin-supplied HTML/JavaScript. Credential fields contain references only. Complex provider mappings can be a validated configuration document; do not build a visual mapping language.

Common source settings belong to Foliwake: stable source ID, plugin ID, enabled flag, owned URL prefix, display name and credential references. Provider settings belong under a namespaced `settings` object. The engine checks common settings; plugin validation adds provider-specific semantic diagnostics without network calls or mutation.

Resolve only the credential names declared for that source. Do not give the plugin the entire environment through its context; do not return resolved values to the browser. Provider authentication is read-only. Changing connection settings or credentials invalidates check results; changing the upstream identity requires binding review, not silently reusing old native IDs for a different repository/account.

**Reserved credential names** (2026-12-12). A credential reference never names one of the engine's own secrets or settings; the plugin would receive the server's secret (`"password": "FOLIWAKE_AUTH_SECRET"`). Reserved, by rule (`src/credentials/reserved.ts`), compared in upper case:

- every name with the engine's prefix, `FOLIWAKE_…` (settings, sign-in and session secrets, the preview secret, the default store keys, mail and integration tokens), including names the engine does not read today;
- a site's preview token, `<SITE>__PREVIEW_TOKEN`;
- the trace exporter's settings, `OTEL_…`.

The system-variable rule of every configuration (`src/sites/credential-env.ts`: `PATH`, `GIT_…`, `NODE_…`, …) applies as well. The engine refuses a reserved name twice: when the source configuration loads (`SOURCE_CONFIG_INVALID`, the problem names the field and says to store the value under a name of its own), and again when it resolves values for a plugin (the sync or check fails; no backend is asked, so neither the environment nor the stored credentials can answer). A configuration that already names a reserved name stops loading until it is changed. A site's own credentials use its namespace (`<SITE>__…`) or any other name; `<SITE>__CODE_TOKEN` is the site's repository read token and may also serve a source that reads the same repository.

Existing `contentRoot` is adapted internally to the stable legacy local source. Do not rewrite config, page IDs, Markdown bytes, release hashes or stored records merely by reading them. Ambiguous legacy/new settings fail validation.

## 4. Operations

The following method names and semantics are normative for the implementation interface. Concrete TypeScript types and fixture examples ship with the plugin API package. All input/output boundaries also have runtime validators; TypeScript declarations alone are insufficient.

| Operation | Input and output | Rules |
|---|---|---|
| `validateConfig` | Unknown settings → valid settings or field diagnostics | Pure; no source access or secrets in output |
| `create` | Valid settings plus engine context → per-source session | No network activity until an explicit operation; no global mutable credentials |
| `checkConnection` | Operation context → access result, observed revision, upstream `binding` and diagnostics | Bounded read-only check; success proves only the tested target/access, not a completed sync; it never changes the accepted binding |
| `beginScan` | Configured discovery scope → scan ID, consistency mode, pinned revision (required for immutable-revision) and upstream `binding` | Git resolves its branch once here; scan handles contain no credentials. in an immutable-revision scan every listed item, page and media revision is the pinned revision or null; anything else is `SOURCE_INVALID_OUTPUT` |
| `listItems` | Scan ID and optional cursor → item descriptors, next cursor or explicit completion | Bounded batches, duplicate-ID detection, cancellation; exhausted budget is incomplete, never an empty completed scan |
| `readPage` | Scan ID, native item ID, engine-assigned page ID, expected (listed) revision and the site's default dialect (`authoringDefault`, passed on to `imageReferences`) and the live code's block definitions (`blocks`: names, labels, variants or argument, fields in definition order with type, level, labels, `format`, `itemQuote`, the answer ID rule `ids` and the known answer IDs `idValues` (labels, aliases and, since 2026-11-24, `variants`: the variants an ID names answers in, null for all), and since 2026-11-24 `variantLabels` (variant → label) so a plugin may accept a variant by its label; null without site blocks) and the site's own hosts (`siteHosts`: live hosts and aliases, the preview base host, the public addresses' hosts; a plugin may write a link to one of them as a root path; null: none) → page result | No silent fallback to a newer revision or another item. v1 has no retained-input fingerprint and no `unchanged` result; the plugin returns the full result and the engine compares content itself |
| `readMedia` | Scan ID and opaque media reference from a page → original-byte stream, media type and observed revision | Engine enforces byte/decode limits and digests; no source URL becomes public HTML |
| `close` | Session → released resources | Idempotent; engine calls it on success, failure and cancellation |
| `readItem` *(optional, 2026-11-20)* | Native item ID, engine page ID (its own, or a provisional one), optional tab, `knownRevision` and *(2026-11-24)* `knownViewRevision`, the `readPage` site fields → page result (optionally with `viewRevision`), or `unchanged` when the item is still at the known revision | For an author's view of ONE item (`authors.view`): no scan, no listing, nothing stored. The item must belong to the source (else `missing`); media are **deferred**: handles for `openMedia`, bytes not read; optional `mediaSizes` (CSS pixels). Same checks as `readPage` (revision before/after → `SOURCE_CHANGED`, size, secrets, no temporary URL). A plugin without it is not viewable (`VIEW_UNSUPPORTED`); the engine never falls back to a scan. `viewRevision` (optional, opaque, ≤ 1000 characters) marks the content the page was made from more finely than `revision`; the engine keeps it with the rendering in memory only and sends it back as `knownViewRevision`, and `revision` keeps its meaning. google-drive-markdown gives `docs:<revisionId>` of the documents.get it converted (its view image handles are bound to it) and answers `unchanged` only when the Drive version is still `knownRevision` (moves and renames) and a `fields=revisionId` documents.get still returns `knownViewRevision` (edits: Drive's `version` lags behind them by minutes); without a revisionId (a reader without edit access) it never answers `unchanged` |
| `openMedia` *(optional, with `readItem`)* | Native item ID and a handle a recent `readItem` gave → media result | In this process only, bound to source and item, short-lived (Google Docs: ≤ 25 min, below the ~30 min `contentUri` life); unknown or expired → `SOURCE_ITEM_MISSING`. Same allow-list, type and size checks as `readMedia` |
| `statItem` *(optional, 2026-11-21)* | Native item ID of an item of the source's selected snapshot → `current` (`revision` written as a sync records it, or null; `viewable`: `readItem` can show it), or a `readPage` `missing`/`error` result | For an author's status of a page (`authors.locate`): the plugin's cheapest check only (google-drive-markdown: one `files.get` of `mimeType,version,md5Checksum`). The engine bounds it to 2 s and, without an answer, keeps the last sync's view; it need not prove the item is still in the source |
| `readTableFile` *(optional, 2026-12-20)* | `{ scanId, path, maxBytes }`: a source-relative path that `SessionContext.tableFiles` named → `ready` (`bytes`, `revision` or null), `missing`, or `error` (with `retryable`, `retryAfterMs`); each result repeats `path` | Reads a table file a collection of the site names ([structured-content.md](structured-content.md) §5.4–§5.5). The plugin answers from the scan's own listing only: a path it was not told, a path with `..`, a link, a submodule or a folder is refused, and nothing is passed upstream as an address. The engine parses, maps and normalizes the bytes; the file is kept only as a private raw table beside the snapshot, never as page media. A session without it reads no table files: a collection of the live code that names the source fails the sync. `local-markdown`, `cli-push` (the folder of the current push), `git-markdown` and `google-drive-markdown` *(2026-12-21)* have it; git-markdown downloads the live code's files as exact `include.paths` and reads waiting-only files with `readOutside`; google-drive-markdown indexes the named paths among the regular files of its own listing (no shortcut followed, two files of one name `SOURCE_UNSUPPORTED`, a listed size over `maxBytes` refused before the download) and takes only the bytes this scan's listing describes (newer bytes a retry finds are retryable `SOURCE_CHANGED`), its revision `sha256:<sha256Checksum>`, or `md5:<md5Checksum>` without a SHA-256. `google-docs` has none |
| `readTable` *(optional, 2026-12-21, with `capabilities.tables`)* | `{ scanId, path, tab, headers, maxRows, maxCells }`: a Sheet tab `SessionContext.tables` named (`tab` null: the first tab; `headers`: the mapped columns, `{ column, localized }`) → `ready` (`table`: the typed table `sheet-table/1`, `revision` or null), `missing`, or `error` (with `retryable`, `retryAfterMs`); each result repeats `path` and `tab` | Reads a Google Sheets tab a collection names ([structured-content.md](structured-content.md) §5.6). The plugin finds the Sheet in the scan's own listing only, by its path (never an upstream ID or an address from the site); a shortcut, a Sheet outside the source's root or two Sheets of one name are not read. It reads the header row and the data of the columns `headers` name only (plugin helpers `sheetColumnIndexes`), refuses a grid over the limits before any data is read (`sheetGridProblem`: `COLLECTION_TOO_LARGE`), and reads under one stability check (repeated at most twice, then `SOURCE_CHANGED`). Each cell is its effective value, typed: `string`, `number` (with its displayed text), `bool`, `date` and `datetime` (serial numbers of a cell with that number format), `error`; an empty cell is null. The engine checks the typed table (`sheet-table/1`), maps, normalizes and validates it; the plugin knows nothing about models. A connection that may not read Sheets (a missing scope, the API switched off) is `SOURCE_SCOPE_MISSING` with the reconnect step. A session without it reads no Sheets: a collection of the live code that names one fails the sync. `google-docs` and `google-drive-markdown` have it |

The engine context supplies an `AbortSignal`, deadline, limits, redacting logger, source-scoped credentials, approved HTTP access and a private scratch location. HTTP access enforces destination/redirect policy and bounded retries. Approved HTTP allows GET, HEAD and POST (POST to obtain tokens, never to modify source documents) with a request body of at most 64 KiB; every destination must resolve to public addresses only (loopback, private, link-local, CGNAT, multicast, reserved, documentation and metadata addresses are refused) unless the operator allowlists the host, and the connection is pinned to the checked address; at most 5 redirects, same host, never https → http, each target checked again; a request carrying credentials (Authorization/Proxy-Authorization/Cookie header or a credential value in URL or body) never follows redirects; GET/HEAD are retried at most twice, POST never; request bodies, tokens and authorization headers are never logged or put in diagnostics. There is no universal token manager. Access to non-public addresses is a **per-source, operator-only** setting `operator.allowPrivateHosts` (outside the plugin `settings`; one source's allowance never applies to another; the dashboard must treat it as requiring separate operator authority, so ordinary source editing cannot widen it). There is no process-wide `FOLIWAKE_SOURCE_ALLOW_HOSTS` allowlist. The address filter follows the IANA IPv4/IPv6 special-purpose registries (incl. IPv4-translated `::ffff:0:a.b.c.d`, local-use NAT64 `64:ff9b:1::/48`, site-local `fec0::/10`, Teredo and the rest of `2001::/23`). These are requirements for conforming plugins, not a sandbox against a malicious installed package. A plugin never opens a direct network connection; this build offers no subprocess (Git) transport (§4.1). *Rate-limit reporting:* an `op.fetch` error names scheme, host and port only — never the path, query, headers or body — has no `cause`, and wraps network-library exceptions; redirect refusals name no target path. Bodies of credentialed requests and token-endpoint responses are never stored or logged by the engine; plugins MUST NOT put them (or `error_description`) into diagnostics or exception messages — report a recognised code from an allowed list, else a generic error.

### 4.1 Session capabilities and budgets ()

All additions are optional fields of engine → plugin inputs; `apiVersion` stays `1`, and plugins that do not use them run unchanged.

**`op.scanDir`.** One private directory for every operation of a session (a sync job: `beginScan` … last `readMedia`; or one connection check), removed by the engine after the session — after completion, failure and cancellation — and swept after a crash. Plugins MUST NOT create other temporary directories.

**Runtime secrets — `ctx.registerSecret(value)`** (`SessionContext`). A plugin MUST register every secret it obtains at run time (an OAuth access token, a signed JWT assertion) **before** using it in a request, a variable that could reach a diagnostic, or a subprocess. Scope: the session; never persisted or shared. At most 64 distinct values per session; registering a known value again is free; a 65th distinct value throws a synchronous `RangeError`; values shorter than 8 characters throw a `TypeError`; no exception text contains the value. A registered value is treated like a configured credential: it is redacted (see §7 for the exact channels), a request that contains it never follows redirects, and a stored field containing it makes the item `SOURCE_INVALID_OUTPUT`. On an engine without `registerSecret` a plugin that needs runtime secrets MUST fail with `SOURCE_UNSUPPORTED` before it obtains or uses one.

**Data extensions — `ctx.dataExtensions`** (`SessionContext`, 2026-12-12, optional). The site's data extensions, the same list every `readPage` of the session gets as `ReadPageRequest.dataExtensions` (`ReadPageSite`, also optional and absent without the setting), known while `create()` runs so that a plugin can choose what to download before it declares its repository (git-markdown adds `dataDownloadExtensions(ctx.dataExtensions)` from `foliwake/plugin-helpers` to its `include` list). Absent when the site has no `files` setting, for a connection check and on engines without data files; a plugin then offers no data files and downloads what it always did. The plugin helpers `dataMediaFiles` (which files a page offers, in the order the engine accepts them; since slice 4d a data link's pointer file `<file>.ptr` in place of the file when the source has one, file-layer §4), `dataLimitOf` (size limit and refusal code before a read: for a data file its kind's default ceiling, or the job's media limit when lower; the engine then applies the site's own limit, registry v2 amendment 2026-12-13) and `dataMediaTypeOf` are the single source of these rules; local-markdown and git-markdown both use them.

**Item cache — `ctx.openItemCache(version)`** (`SessionContext`, 2026-11-13). An engine-owned acquisition cache for upstream bytes a plugin has verified and checked, kept in the site's state directory across syncs so an unchanged file need not be downloaded again. A narrow capability: entries are named by key (`^[A-Za-z0-9_.:-]{1,200}$`, stored under the SHA-256 of the key, never a plugin-chosen path); the plugin reaches no other state and no store. The engine scopes the cache to the site, the source, the plugin's package and normalization versions, the source settings, the access principal of the credentials and the plugin's rule `version` (`^[a-z0-9][a-z0-9.-]{0,63}$`); a change of any of them starts empty and removes the old entries of the source. `put(key, bytes, meta)` is atomic and bounded (8 MiB per entry, flat metadata of at most 32 string/number/null fields and 4 KiB, 256 MiB and 20 000 entries per namespace, least recently used first out) and refuses bytes or metadata that contain a secret of the session; it returns false instead of throwing. `get(key, sha256?)` re-hashes the stored bytes and returns null for a missing, corrupt (removed) or, with `sha256`, different entry. A plugin MUST use a cache entry only together with fresh evidence from the upstream for this scan (e.g. the same file ID and content checksum in this scan's listing), MUST NOT store bytes it has not verified and checked as it checks the content it returns, and MUST NOT let a cache hit stand in for an access or listing failure. Absent for a connection check and on engines without it: the plugin then downloads as before. Counters (opt-in timings): `source-cache.hit`, `.miss`, `.stale`, `.corrupt`, `.write`, `.refused`, `.write-failed`, `.evicted`.

**Request kinds — `FetchInit.metric`** (2026-11-13). An optional short lower-case name (`^[a-z][a-z0-9-]{0,31}$`, e.g. `drive-list`) that the engine also counts as `http.requests.<metric>` in the opt-in timings; any other value refuses the request before it is sent.

**Manual redirects — `FetchInit.redirect`** (2026-11-20). `'follow'` (default) keeps the rules above: same-host redirects only, at most 5, never https → http. `'manual'` returns a 3xx response unfollowed, with its `Location` header, so a plugin can check a redirect to another host against its own rule and request the target with a new `fetch` (every engine check applies to it again: public address, budget, ledger). Any other value refuses the request before it is sent. Used by the Google Docs connectors for images on `docs.google.com`, which may redirect to `*.googleusercontent.com`.

**The engine has no Git egress transport** (no `requestEgress`, `op.egress` or `op.egress.spawn`). The session context has no `requestEgress` and operations have no `op.egress`; the public types `EgressRequest`, `GitAuthorization`, `Egress`, `GitSpawnRequest`, `GitSpawnResult` and `GitSpawnOutcome` are removed from `foliwake/plugin-api`, and `createTestGitLauncher`/`createTestGitEgress` from `foliwake/plugin-testing`. Plugin MUST (unchanged, the former MUST 4): **if a capability the plugin needs (`requestEgress`/`op.egress`, `registerSecret`, …) is absent, fail with `SOURCE_UNSUPPORTED` before connecting or using a token; never connect directly and never start a subprocess that reaches the network.** A connection check of such a source is reported as not supported, never as a success.

**Sheet tabs — `ctx.tables`, `ctx.waitingTables`** (`SessionContext`, 2026-12-21, optional). The Sheet tabs of this source that the site's collections name (`{ path, tab }`, `tab` null for the first tab), live and waiting code together, sorted; `waitingTables` lists those only the code waiting in preview names. Each is read with `readTable`. Absent when the site reads no Sheet from the source: such a session is exactly as before (google-drive-markdown then skips Sheets as Google-native files with a warning; with it, Sheets of its listing are tables, never pages).

**Table files — `ctx.tableFiles`, `ctx.waitingTableFiles`** (`SessionContext`, 2026-12-20, optional). The table files of this source that the site's collections name, live and waiting code together (source-relative posix paths, sorted), known while `create()` runs so that a plugin can choose what to download; each is read with `readTableFile`. `waitingTableFiles` lists those only the code waiting in preview names: a plugin reads them apart, so they can neither fail nor exhaust the live acquisition (git-markdown requests the others as `include.paths`, exact paths of its repository request, and reads these with `RepositoryAccess.readOutside`, a single blob against the same pin with a budget of its own; a plugin that reads each file when asked, as google-drive-markdown does, needs nothing more: the engine gives a waiting-only read the waiting code's own requests and bytes, and a problem of such a path, a duplicate name included, fails only its read, never the listing). A table file is never offered as a page's data file (plugin helpers: `reserved` in `dataMediaFiles` options). Absent when the site reads no table from the source (without the site setting `collections`, always), so such a session is exactly as before.

**Budgets (operator-only; a plugin can never raise them).** `limits.maxDownloadBytes` counts bytes received through the approved access (`op.fetch` bodies) and stops the transfer when exceeded. `limits.maxDiskBytes` covers `scanDir` + `scratchDir`; it is **a controlled threshold with possible overshoot**: usage is checked at start and after each operation  and the job is stopped once it is above the limit, so a writer can exceed it within one operation. A free-space floor (`fs.statfs`, operator `FOLIWAKE_SOURCE_MIN_FREE_BYTES`, default 1 GiB) refuses to start and stops jobs below it; nothing reserves free space across processes. Default for both budgets: the snapshot budget (`maxSnapshotBytes`, 1 GiB). Precedence: source `operator.maxDownloadBytes`/`maxDiskBytes` > the plugin's deployment entry (`foliwake.plugins.json`: `{"package"|"shipped": …, "limits": {…}}`, §2.1) > default. `op.limits.maxDownloadBytes`/`maxDiskBytes` are informational. **Behaviour change:** `op.fetch` bodies count against the download budget, so a fetch-only plugin that downloads more than the budget in one job fails with `SOURCE_LIMIT_EXCEEDED`. `operator.httpsPorts` is still parsed, validated and shown read-only in the dashboard, but no engine path reads it in this build (its only consumer was the removed Git proxy).

`limits.maxRequests` counts engine → plugin operations and every `op.fetch` request (redirects and retries included).

**Test-only seams** (unreachable from settings, the CLI and runtime configuration): `SyncOptions.testSeams.resolve` (name resolution inside the source's own policy) and the conformance kit's `Fixtures.fetch` (§8).

`listItems` yields stable native IDs, observed revision when available and optional display information. Native IDs and cursors are opaque data: never interpolate them into disk paths or store keys. Foliwake allocates/reuses page IDs durably before `readPage`; local/legacy Markdown uses its validated front-matter ID as native identity and preserves existing page IDs on adoption.

Page results are a discriminated union:

- `ready`: complete normalized document and its media references.
- there is no `unchanged` result in v1.
- `missing`: explicit source evidence that the requested item is absent; retain existing live content and ownership.
- `error`: structured diagnostic, retryability and optional retry-after delay. No successful partial page.

Sync may select pages or a whole source, but a whole-source enumeration is complete only after its final page of discovery. If any selected page/media fails, do not select the new sync snapshot. Unselected errors may be reported without blocking an independent selected-page operation when retained ownership evidence is sufficient. Missing observations never implicitly publish a deletion.

## 5. Normalized pages and media

V1 reuses **Foliwake Markdown**, including existing front matter and named `component` fences, as the portable ingestion document. It does not introduce a second rich-text tree or component schema. Google Docs authors still write normal documents: the plugin performs conversion internally.

A `ready` result contains:

- `nativeId`, the engine-assigned `pageId`, observed provider revision (or explicit unavailable value), normalization version and fetch time.
- UTF-8 Markdown bytes satisfying the existing content contract: `id`, `path`, `title` (`path` and `title` may come from the source's path mappings instead, §5.1, and a document a rule matched may then have no front matter at all; `id` may be left out where the engine binds the page, §5.2), supported optional metadata and component syntax. An `id` the document writes equals the supplied page ID after the shared identity-mapping step below. Paths are final canonical site paths; the engine checks ownership, never blindly prefixes twice.
- A source-location map from generated document ranges to native document elements/fields. Markdown sources preserve original file/line/column information; Docs diagnostics show document/tab/element references rather than invented author-facing Markdown lines. lines are 1-based, count every line of the generated document (front matter included) and ranges are inclusive. `identity` maps line/column to the same position of the named file; `ranges` maps a line to the origin of the first covering range (a file origin shifted by the line offset, an element origin as is); an uncovered line gets no origin. The engine maps every content diagnostic through this map and stores the map with the snapshot.
- A list of media references mapping document-relative asset names to opaque source handles and original locations. Foliwake materializes them in the private snapshot with traversal/symlink protections. Equal names in different sources cannot collide.
- Diagnostics for unsupported content. Unknown elements must not disappear silently. Never return executable provider HTML, scripts, styles or provider-specific component definitions.

*Helpers:* the engine provides four public, pure helpers in `foliwake/plugin-helpers`: `substituteFrontMatterId` (byte-preserving id substitution), `frontMatterId` (read the native identity), `imageReferences` (local image references with the engine's rules) and `isValidPageId` (page-ID grammar). The engine still validates plugin output independently.

Local/Git Markdown preserves original bytes when no identity remapping is needed. If a new source requires a different site-wide page ID, the local/Git plugin uses an engine-provided normalization helper for a narrowly defined front-matter ID substitution before returning `ready`, retaining an origin map; it must not reformat the whole document. Legacy adoption performs no such substitution. This transformation is covered by byte-preservation tests.

The engine independently parses the document, checks IDs/paths/components, sanitizes HTML, fetches declared media and applies current image limits/alt rules. It computes digests of exact acquired document/media bytes and records plugin/version/config-mapping provenance privately. Media decoding and responsive variants belong to the engine, not each plugin. No new media format is enabled by installing a plugin.

### 5.1 Path mappings (`sources[i].mappings`, 2026-11-14)

A source entry may carry `mappings`, an engine-owned key next to `owns`, `settings` and `operator` (not in `settings`: the rules do not depend on the plugin, whose schema never sees them). They are ordered rules that give each Markdown document of the source its page path and metadata from its **source-relative path**, the `document` every plugin already reports (Drive: relative to `subfolder`, names as in Drive; Git: relative to the source folder; local Markdown: relative to `root`). Plugins are unchanged; Drive, Git and a local folder behave the same. A source without `mappings` behaves exactly as before (same configuration digest, snapshots and pages).

```json
{ "id": "docs-de", "plugin": "google-drive-markdown", "owns": ["/guides/de"],
  "settings": { "auth": "service-account", "folderId": "<Guides>", "subfolder": "German", "identity": "file-id" },
  "credentials": { "serviceAccountKey": "DOCS_DE_DRIVE_KEY" },
  "mappings": [
    { "match": "{*}[{topic}]/{*}[{subtopic}]/{lang:en|de|fr}.md",
      "path": "/guides/de/{topic}/{subtopic}/{lang}",
      "metadata": { "country": "de", "topic": "{topic}", "subtopics": ["{subtopic}"], "lang": "{lang}", "template": "guide" },
      "note": "guide: topic folder / subtopic folder / course language" }
  ] }
```

`1. Getting started [basics]/1. Install [install]/en.md` becomes `/guides/de/basics/install/en` with `lang: en`, `template: guide` and the page fields `country`, `topic`, `subtopics`; the file itself needs only `title` and `description` (with `"identity": "file-id"`; with front-matter identity also `id`, §5.2). A guide covering several subtopics writes `subtopics: [install, upgrade, uninstall]`, which replaces the rule's list.

**A rule** has `match` (required), and optionally `path`, `metadata`, `ignore: true` (the documents it matches are not pages; with no `path` or `metadata`) and `note` (for people, at most 500 characters). Unknown keys are refused. At most 50 rules per source; `[]` is refused (leave the key out for none).

**`match`** is a pattern of `/`-separated segments, one per segment of the document path; the last one is the file name **with** its extension and must end with `.md` (`{lang}.md`, `index.md`: nothing is cut off or guessed; `index.md` has no meaning of its own). In a segment:

- literal text, compared exactly (case, spaces, dots, brackets, Cyrillic) after Unicode NFC normalization of both sides;
- `{name}` (a lower-case letter, then lower-case letters, digits and `_`, at most 32 characters) captures one or more characters within the segment, never `/`; each name at most once per rule;
- `{*}`: the same without a name;
- `{name:a|b|c}` (2026-11-15): captures exactly one of the listed texts, compared exactly after NFC like literals (no regular expressions); the values are tried in their order, each as literal text in its place. At most 20 values, none empty or repeated, and at most one list per segment. `path` and `metadata` use the capture as `{name}`. `{*} [{topic}]/{*} [{subtopic}]/lesson/{lang:en|de|fr}.md` never takes `questions.md`, `faq.md` or `de.md`, whatever the order of the rules;
- `{**}`, only as a whole segment and at most once: zero or more whole segments (`{**}/drafts/{*}.md`).

Only `/`, `{` and `}` are special (and `:` and `|` inside a placeholder); there is no escape (a document name with a brace matches no rule) and no regular expression. Two placeholders in a row are refused (ambiguous). Within a segment the first literal is anchored at the start, the last at the end, and the ones between take their leftmost fit — the algorithm of the `query.yaml` globs (`segmentSplit` of `@foliwake/release-formats/query`): `{*}[{topic}]` on `1. Грядки [a] [b]` captures `a] [b`, which then fails as a value, never silently.

**`path`** is a page path template: literal text and `{name}` captures of `match` (no `{*}`/`{**}`). Without it, the rule gives metadata only and the file's own `path:` is required. **`metadata`** maps front matter keys to a template text (`"{lang}"`, `"lesson {subtopic}"`), a constant, or — for page fields only — a list of template texts (at most 20). It may set `title`, `description`, `lang`, `template` and page fields (content-components.md §2.2); `id`, `path` and `authoring` are refused. At most 32 keys per rule.

**Checked when the configuration loads** (`SOURCE_CONFIG_INVALID`, `sources[i] (id): "mappings": rule N: …`): the grammar above, captures used in `path`/`metadata` that `match` does not have, two rules with the same `match`, a `path` whose literal text is not a page path (checked with every capture as one letter), constant values that break their field's rule. Whether an earlier, wider rule hides a later one is not computed: the dry run below shows it.

**Applied by the engine**, when a sync checks its pages and whenever pages are compiled (page check, dev, preview, publish, changes): for each Markdown document, the **first rule whose `match` fits** gives its values; the file's front matter wins key by key (content-components.md §2.2). Then:

| Case | Result |
|---|---|
| No rule matches a `.md` document | `SOURCE_PATH_UNMAPPED` (error): the snapshot is rejected, like any content error. Add a rule, or `{"match": "notes.md", "ignore": true}`. When a rule would fit but for its list of values, the message names the rule and the value, and the fix says to add the value to the list (`it` to `{lang:en|de|fr}`) or ignore the file. |
| A captured value breaks the rule of where it goes | `SOURCE_MAPPING_VALUE_INVALID` (error), naming the file, the value and the rule. In `path`: each capture must be a path segment (lower-case letters and digits joined by single `-` or `_`; never lower-cased or transliterated for you), and the whole path normalized, not reserved, at most 200 characters, inside `owns` (else `SOURCE_PATH_NOT_OWNED`). `lang`: a language tag. `title`/`description`/`template`: not empty. Every value: at most 500 characters, no control characters. |
| Two documents get one path | Both `CONTENT_PATH_DUPLICATE`; the order of files never decides. |
| The file writes `path:` too | The file's path is used, with the warning `CONTENT_PATH_OVERRIDES_MAPPING`. |
| An `ignore` rule matches | Not a page: no snapshot item, not compiled. When the plugin reports the item's path at discovery (`ItemDescriptor.path`, §5.2: Drive, Git and local Markdown do), the item is dropped before identity and before `readPage` — never read, never bound, so it needs nothing the plugin requires of a page (e.g. a front-matter `id`). Without a reported path the plugin still reads it. |

Images are untouched: a reference resolves against the **file** in the source (§5, content-components.md §5.2), never against the page path, so any `path` keeps relative image links working. Links between pages are site paths, as before.

**Lifecycle.** `mappings` is part of the source's `configDigest`, so a change of the rules makes the selected snapshot an incompatible base for an incremental sync (`SCOPED_BASELINE_INCOMPATIBLE`: every item is read). The plugin's item cache is keyed by the digest **without** the rules (`readConfigDigest`): changing rules re-reads no upstream file that is cached. A snapshot records the rules it was made with (`manifest.mappings`, only when there are some) and is compiled with **those** rules until a sync with other rules selects another snapshot — changing the rules alone changes nothing that is published. The next sync → preview → publish moves pages whose path changed (`moved`: same page id, new path; the old URL answers 404, no redirects) and changes the entries whose fields changed. A working-folder (local Markdown) source is read when a command starts and uses the configured rules. Rules are saved with the site entry (`foliwake site set sources.N.mappings '[…]'`, `site edit`), which keeps revisions and history.

**Dry run**: `foliwake source mappings check [--site] [--source] [--file rules.json]` applies the configured rules (or the file's, for one source) to the documents the source already has — a snapshot source's selected snapshot, a working folder's files — without reading upstream or changing anything. It lists every document with its page path now (the rules the pages are compiled with now) and with the checked rules, `ignored` / `unmapped` / `invalid` documents and every problem the next sync would report (unmapped, invalid values, duplicate paths, overrides, paths outside `owns`); the exit code is 1 when there is an error. It also tries **every** rule on every document, not only the first that fits, and prints the documents per rule (`rule 1: 72; rule 2: 10; rule 3: 0 (10 shadowed by rule 1: …/questions.md)`, `rules` in the result) with two warnings: `MAPPINGS_RULE_UNUSED` (a rule fits no document of the source) and `MAPPINGS_RULE_SHADOWED` (a rule fits K documents, but earlier rules take all of them; the warning names them and one document). Both are advisory and count only the documents the source has now. It is advisory: saving rules is not refused because of it.

## 6. Revisions, snapshots and recovery

Two consistency modes are explicit:

- **Immutable revision:** the source can read all selected inputs at a pinned revision. Git uses one commit SHA for discovery, Markdown and media. Branch movement cannot change an in-progress acquisition.
- **Observed current:** the source may expose a revision without allowing historical reads. Read the selected content, check that it matches the expected revision where supported and validate revision stability around separately fetched media. If it changed, fail with `SOURCE_CHANGED`; do not label newer bytes as the earlier revision. Where no reliable revision exists, report that limitation and identify the acquired bytes by digest. Do not claim atomic upstream consistency.

An upstream revision is not a substitute for the engine's byte digests. There is no cross-provider transaction. Snapshot identity includes normalized document/media bytes and the applicable mapping/normalization version; sensitive access tokens and expiring signed URLs are excluded from public identity and diagnostics.

A page may name items of the site's media catalog (`asset:…`, [media-catalog.md](media-catalog.md) §6): a plugin passes the text through and offers no media for it; the engine resolves the names during the sync and keeps them in the snapshot manifest (`assets`).

Foliwake owns snapshot manifests, completeness, immutable storage and selection CAS/serialization. Capture the configuration revision at job acceptance; cancellation, disabled sources, changed binding/configuration or an older job finishing late cannot replace a newer selection. Incomplete acquisitions stay private and unselected.

Recovery reuses retained acquired bytes and pinned inputs. If an observed-current source can no longer supply the requested revision and complete bytes were not retained, that job fails; a new explicit sync creates a new job. Do not secretly resume with current upstream content under the old snapshot identity.

**Retention of snapshots.** Source files of old versions are kept on the server for a limited, configurable time. Live
pages, history and rollback come from the object store and do not need them, so being behind a live page is no reason
to keep a snapshot. Per source, enabled or not, a snapshot stays while one of these holds:

- it is the selected one;
- an operation that has not finished may need it: the operation names it, or names a release made from it (its target
  and its base, since a reference write may or may not have landed; the target of a rollback; the preview a migration
  or a review is about). One step: what those releases were built on is not followed, and a rollback itself reads the
  store only;
- the newest preview was built from it. That preview may wait longer than the days below, and its edits, the revision
  in its source links and a review with changed tables only are read from there;
- it is among the last `keepLast` used ones (3);
- it was used in the last `keepDays` days (30; `"forever"`: nothing is removed).

Used means selected, until the moment another one is selected in its place, or named by an operation, at the operation's
time. The two numbers are the site setting `snapshots: { keepDays, keepLast }`; who wants every source file sets
`"forever"`, or relies on Git or the document itself.

*Order.* The newest preview is the one of the highest generation, the last used snapshots go by the sequence of their
selection, never by the clock. When the state database does not know the current selection of a source (it was restored
from an older backup), nothing of that source is removed and the report names it. A selection recorded as not finished may have finished after such a
backup: its snapshot counts as used until the next selection, but not among the last `keepLast`.

*Running readers.* `keepDays` is at least 7. A reader opens the snapshot that is selected when it starts; that one stays
for a week or more after it is replaced, however many selections follow. So readers register nothing. A process that
reads one snapshot for longer than `keepDays` after it was replaced (a `foliwake dev` left open) has to be restarted,
and an editor integration command that stopped halfway and is resumed later than that may end with `SOURCE_SNAPSHOT_GONE`.

*Cleanup.* It runs after every sync that selected another snapshot (not after one that found no changes), and for every
source as `foliwake source gc --apply`, by the setting as the configuration has it at that moment. A snapshot leaves its folder in one step, so it is whole or gone. When the
setting, the selection or an operation's record cannot be read, or an unfinished operation names a release the state database does
not know, nothing is removed.

*Missing snapshots.* Asking for a snapshot that is not there is `SOURCE_SNAPSHOT_GONE`; for one without its manifest,
`SOURCE_SNAPSHOT_DAMAGED`. The cleanup never removes the selected one; a lost one is restored from a backup. Other errors of the file system stay what
they are.

Sync never changes refs (neither refs/preview.json nor refs/live.json). A successful preview changes refs/preview.json by contract, never refs/live.json; publication changes refs/live.json. Preview and publication name selected retained snapshots, preserve unrelated pages, and reuse existing code-compatibility/rebase checks. Rollback and visitor delivery work when every source is offline. Disabling/uninstalling a plugin leaves published pages, ownership reservations and the selected snapshot intact; further sync fails with an actionable unavailable-plugin status that says the source is disabled or the plugin uninstalled, which snapshot stays selected, that published pages are kept and that ownership stays reserved. *Disabled sources:* a disabled source whose plugin is not installed is accepted in the configuration; its last complete valid snapshot may be explicitly published without the plugin; code-compatibility and path-conflict checks remain mandatory.

*Release 1 from a preview:* a preview that brings its code to a site without any live release makes release 1 from
it first, the code and no pages (releases-delivery.md §3.4). It is the one preview after which refs/live.json exists
where it did not; it publishes no page.

*Complete acquisition:* only a complete, valid acquisition is ever selected: discovery complete, every item ready, every media reference fetched and digested (a snapshot missing required media bytes is never complete), no error diagnostic (content errors included) and no ownership, path or identity conflict. Every sync job is stored as an attempt with redacted diagnostics. A rejected attempt keeps the last complete valid snapshot selected and is shown explicitly as "new changes not accepted, previous snapshot selected". Preview/publish never silently substitute the previously selected version for a requested page whose latest sync failed (`SOURCE_SYNC_REJECTED`); using the previous version requires an explicit option. An "invalid editorial draft" model may come later.

### 5.2 Page identity without `id` (`ItemDescriptor.path`, 2026-11-14)

`listItems` may report each item's **document path** (`ItemDescriptor.path`: source-relative posix, ≤ 1000 characters, exactly the `document` its `ready` page will have — a different `document` is `SOURCE_INVALID_OUTPUT`). Optional and additive: a plugin that does not set it behaves as before. Drive, Git and local Markdown set it for every native ID that names exactly one file (two files with one id stay `CONTENT_ID_DUPLICATE`, never dropped by a rule that matches the first of them). The engine uses it before anything is read:

- **path mappings at discovery**: an item whose path an `ignore` rule matches (§5.1) is dropped — not bound, not read, not in the snapshot;
- **readable new page IDs**: a new binding that needs a namespaced ID (below: a native ID that is not page-ID grammar, such as a Drive file ID, or one taken elsewhere) is named after the page path the first matching rule gives, else the document path without `.md`: `/guides/de/basics/install/en` → `docs-de-basics-install-en-<12 hex>`. The hash stays over `[source ID, native ID]`, so the name never decides identity and two items never share an ID by their paths. An ID is computed once, at the first binding, and recorded in the ledger; renaming or moving the document later never changes it (the page keeps its ID and gets a new path: `moved`). Without a path, the head is the native ID as before.

A path that is not a valid document path decides nothing (the item is read as without one; its page reports its `document`). An incremental or scoped sync never keeps an item listed under a path other than its base document: it is read (`document-moved`). A path with a credential value fails the listing (`SOURCE_INVALID_OUTPUT`).

**Front matter without `id`.** Where the engine binds the page (every layout with a page ledger: synced sources, combined roots), a document may leave `id` out: its page ID is the bound one (from the sync, or the snapshot manifest when a snapshot is compiled). A written `id` must still equal the page ID (the sync reports `SOURCE_INVALID_OUTPUT` otherwise); an invalid written `id` is an error, never replaced. A plugin substitutes `id` only when the document writes one (`substituteFrontMatterId` refuses a document without one). The legacy `contentRoot` and a single local working folder bind nothing, so `id` stays required there, as does a local folder in a combined root (its native identity is the front-matter `id`). With front-matter identity (Git, local Markdown, Drive's default) the native ID still is the `id`, so those documents keep writing it. **Drive `identity: "file-id"`** (setting of google-drive-markdown, default `front-matter`; Н9): the native ID is the Drive file ID, so a file needs no `id`, and renaming or moving it keeps its page (same page ID, new path). A re-uploaded file is a new page, which the published-path guard keeps off the old page's live path. The setting is part of the source's binding, so switching it on an existing source is `SOURCE_BINDING_CHANGED`. Plugin README, "Page identity".

*Upstream binding:* every scan and connection check reports `binding`, the stable identity of the connected upstream without secrets (repository + chosen subfolder, Drive folder ID, …; a branch or commit is a revision, not an identity; null when there is none — for local Markdown a fixed exception). The engine persists the first accepted binding; a different one blocks sync and reuse of the source's page IDs (`SOURCE_BINDING_CHANGED`) while existing delivery keeps working. A successful connection check never changes the binding.

*Identity:* page identity never depends on processing order. The engine persists (site, source ID, native document ID) → page ID once and treats it as authoritative; the current path is not consulted again. When migrating from a legacy configuration, existing live IDs are preserved; a path may serve as evidence only at that initial adoption and only when the correspondence is unambiguous; ambiguity is an error, a published page is never renamed automatically. Renaming a bound source ID (or changing its plugin) is refused for now; its display name may change freely.

*Page ledger:* every page ID the site ever binds or publishes is recorded in a **page ledger** in the site's state database, with its owner. Rows are never removed and an owner never changes (the one sanctioned exception is below), so an unpublish or a rollback can never free an ID. Every operation that can bind an ID — sync, and preview/publish of local folders — **reserves** the new ID in the ledger, in the same state lease as the identity decision, before any store write (write-ahead). The ledger is **verified** against the store at sync acceptance, sync selection and every pin: the first verification backfills every release a rollback can reach (the live and preview chains); later ones read incrementally from the verified heads. A new binding needs a complete store read in the same command, not older than the verified generation; otherwise `SOURCE_IDENTITY_UNVERIFIED` (no silent fallback to a remembered list). Ambiguous history or ownership blocks new bindings with a clear diagnostic; delivery keeps working. A page never takes the path another page ID is currently published at (`SOURCE_PUBLISHED_PATH_CONFLICT`): published pages are never renamed.

*Re-created source items:* the one sanctioned rebinding of `source_bindings` (`src/sources/page-replace.ts`). A sync binds a **new** item to an **existing** page ID instead of a new one when all of this holds: the item's discovery path (`ItemDescriptor.path`) is mapped by a rule to a page path; exactly one page of the same source is live or in preview at that path now; the item bound to that page is no longer listed by the source; no other listed item maps to that path. The old item's binding is removed, the new item's names the page, the ledger row keeps the page, owner and published paths (only its native ID changes), and `page_replacements` in the state database records it (page, path, old and new native ID and document, reason `sync`). The sync reports `SOURCE_PAGE_REPLACED` (warning). Live is unchanged until the page is published; the new content is an ordinary change of that page. If the page then reads as another path (front matter), the sync is refused (`SOURCE_PAGE_REPLACE_MISMATCH`). Anything ambiguous is left to the existing checks: two listed items for one page path stay `CONTENT_PATH_DUPLICATE`, whose diagnostics carry `claimants` (document path, native ID, `ItemDescriptor.modifiedAt` when the plugin lists it, page path). The operator can force a rebinding the sync leaves alone: `foliwake page replace --path <url> --with <native id>` (core `sources.replacePage`, admin role): it shows the plan, applies it on confirmation (`page_replacements` reason `command`), and refuses when the new item feeds another page that is live or in preview.

*Namespaced IDs:* every new ID that needs a source namespace is `<readable native slug>-<hash>`, the hash over the JSON-encoded pair `[source ID, native ID]`; a collision is an error, never a fallback. Already bound or adopted IDs are not changed. The readable part is the item's mapped page path or document path when the plugin reports one (§5.2).

*Sanctioned ownership transfer:* the no-ledger layouts are only the legacy `contentRoot` source and a single local working folder. A page published by such an earlier configuration has no recorded owner. The primary source (`content`) keeps its own such pages; any other source — e.g. a Git source replacing `contentRoot` — takes them over only after the operator accepts it explicitly (`foliwake source adopt-pages <id>`, formerly `accept-ownership --source <id>`; recorded in the ledger, only for pages at paths that source alone owns). Until then the source's sync/pin is blocked (`SOURCE_OWNERSHIP_UNACCEPTED`) and nothing is renamed. No single source becomes primary just because it owns `/`.

*One authoritative state database:* a site has exactly one state database (multiple delivery servers are fine; several publishers with different databases for one site are unsupported). The ledger is part of the **mandatory backup**. When the store has published releases but the database has no identity state and no publisher history, the engine refuses sync/preview/publish bindings (`SOURCE_STATE_MISSING`, restore from backup) instead of silently creating an empty database; delivery keeps working.

*Null binding of local Markdown:* the bundled local-markdown plugin reports `binding: null` — a fixed exception. Moving its folder (changing `settings.root`) or replacing its contents is a change of the **same** source; a different content set needs a **new** source. Its ownership persists through the stable source ID and the Markdown front-matter IDs.

*Missing working folders:* a local Markdown source is read from its folder (`settings.root`) when the content root is
put together, by `dev`, `page check`, `page changes`, preview and publish. A folder that does not exist, is not a
folder or cannot be read refuses the operation with `SOURCE_FOLDER_MISSING`; it is never read as an empty one. When
the process has no file handles left (`EMFILE`, `ENFILE`), that is the error, and not a missing folder. With several
sources, a file or folder in it that is gone, cannot be read or is no longer a file while the sources are copied
together refuses it in the same way. A file whose copy fails is copied once more, read and written as two steps: a
read that fails then is reported as trouble of the source, a write that fails as an error of the copy. Folders are
checked one source after another, so sources before it may have been read by then, and the page ledger may have been
brought up to date with the store. Guaranteed is that no preview and no publication is made from what is left: the
refs of preview and live stay. The error names the source; the folder is named only on the computer that runs the
command, never in an answer of a server, a dashboard job or an integration command. Of an error of the file system the
messages in those (errors, reasons, diagnostics) tell only its code and the call that failed (`EACCES: permission
denied, open`), no file, and nothing of the message after the first name it quotes; the log of the server has its
words. Titles, names and revisions are content: the rule does not touch them. An empty folder is a valid source
without pages. Where the pinned copy is made from the folder itself (one source), a folder or a part of it that is
gone or unreadable then fails the operation with `PUBLISH_CONTENT_MISSING`, with the same guarantee. A sync of the
source reports `SOURCE_UNAVAILABLE`, as for any source that cannot be reached.

*Stale sources:* a preview/publish that would use a stale source's older snapshot is refused with three ways out: sync the failing source, name pages of healthy sources explicitly, or `--use-selected <source>`. A truncated failure list (more than 1000 failed items) counts as a whole-source failure. Pages of a stale source that did not fail themselves are published from its older snapshot with a warning.

*Identity, paths and provenance:*
- A page's ownership is permanent and separate from its path history: the ledger records the page's **current** path (its highest release), and an ownership acceptance requires every current path (live and preview now) to be owned by the accepting source alone; an old path never decides the owner; a live/preview disagreement assigns nothing.
- Published-path clashes are checked per preview/publication for the selected pages and the result they produce (current live for publish, current preview for preview): a page may take a path only when the page there leaves it in the same publication. A move followed by reuse of the old path is two publishes (or one with both pages); unrelated updates are never blocked; IDs never change. Sync never rejects a snapshot for a pending move.
- `--content` is refused for a configuration that needs the ledger (no second path around its checks).
- **Release provenance:** for every release the publisher is about to make current (publish, preview, code promotion, rollback, init, rebases; recovery only resends a CAS whose record exists), it writes an immutable record `<prefix>provenance/<site_release>.json` before the ref CAS: the state database's random `db_instance`, its `ledger_seq` (bumped by every binding or acceptance commit), the page owners, and digests binding it to the exact bytes of the site-release and content-release objects. A per-channel transition marker `<prefix>provenance/transition.json` (also kept in the database) names the first generation with records; a release at or after it without a valid record is an error, never "an old release". Verification (at sync accept, sync select, every pin, including a single remote source's pin) reports distinct codes: `SOURCE_PROVENANCE_MISSING`, `SOURCE_PROVENANCE_INVALID` (record does not match the exact content), `SOURCE_FOREIGN_STATE` (another state database), `SOURCE_STATE_STALE` (this database restored from an older backup), `SOURCE_IDENTITY_MISMATCH` (store and ledger disagree about an owner). all preview and publish operations of the site are then blocked (not only new bindings); delivery keeps working. Sites without identity state (legacy layouts) write no records, so existing releases and buckets stay byte-identical. Scope: protection against inconsistent state and accidental changes, not against an attacker with full storage access.
- New bindings need a verification made at selection (sync select or the pin), not only one from job acceptance. The store history read is limited to 100 000 releases per channel; beyond it the result is `SOURCE_HISTORY_LIMIT` (never an incomplete history accepted). Two requests of one batch that compute the same namespaced ID both fail, and the batch binds nothing.

*Plugin exceptions:* an exception thrown by **any** plugin method may carry `code` = one of `SOURCE_UNAUTHORIZED`, `SOURCE_FORBIDDEN`, `SOURCE_UNAVAILABLE`, `SOURCE_RATE_LIMITED`, `SOURCE_CHANGED`, `SOURCE_UNSUPPORTED`, `SOURCE_LIMIT_EXCEEDED`, `SOURCE_ITEM_MISSING`, `SOURCE_CONFIG_INVALID`; the engine keeps that code, scrubs credential values from the message, and maps every other exception to `SOURCE_SYNC_FAILED`.

*Network:* link-local and cloud metadata addresses (169.254.0.0/16, fe80::/10, fd00:ec2::254 and their embedded-IPv4 forms) are refused for every source, even for a host in `operator.allowPrivateHosts`; `100:0:0:1::/64` (RFC 9780) is not public. Subprocess transports (Git) are not yet covered by the approved access: none is offered by the engine.

*Provenance:*
- **Recovery is restoration only**: a provenance error blocks all preview and publish of the site until the cause is restored — the provenance object, the transition marker or the manifest from a backup of the bucket, or the state database from its backup. There is **no acknowledge command**: accepting a missing or changed record would bypass the check. If a release never got a record (made by an older engine or another database after the transition), no automatic recovery exists yet; a verifiable reconciliation of one release with the ledger is a later task. Engines older than provenance (and other databases) must not be used to write to a site after its transition.
- The effective transition generation is the earlier of the database's and the store's marker; a disagreement is `SOURCE_PROVENANCE_INVALID`. If both markers are lost (two independent losses) records are no longer required — a documented limit within the stated scope.
- Content releases are content-addressed: their bytes must hash to their name on every read and before any record is written (publish, preview, rollback…); a changed manifest is `SOURCE_PROVENANCE_INVALID` and is never covered by a new record.
- A record's `generation` must equal its release's position in the chain.
- Sync keeps every verification code at job acceptance (no longer reported as `SOURCE_STATE_MISSING`).
- Layouts without the ledger (legacy `contentRoot`, a single local folder) never get a database identity, so they never write provenance — also after `foliwake source sync`.

*Network:* "metadata" covers 169.254.0.0/16, `fd00:ec2::254`, Azure WireServer 168.63.129.16, Alibaba 100.100.100.200 and Oracle 192.0.0.192, plus every IPv6 form embedding them (mapped, translated, compatible, NAT64 incl. local-use, 6to4, Teredo); these are refused for every source, also allowlisted ones. Runtime secrets (tokens obtained during a session) are registered with `ctx.registerSecret` before use (§4.1, ).

*State database access and selection changes:* every engine connection to the site's state database waits a bounded busy timeout (5 s) instead of failing at once with "database is locked"; status readers (identity, sync attempts, stale sources) open it read-only — no migration, no table creation, no hidden write, and a missing database is never created. When the selected snapshots keep changing while a preview or publication pins its content, the operation is refused with the shared engine code `SOURCE_SELECTION_CHANGED` and nothing is changed. Exact per-page preview provenance (part 3) is a later data-contract change; until then a publication of a reviewed preview checks the whole site strictly.

*Deferred pages (2026-11-13, PR "Drive sync: a file still being saved", not accepted):* in an incremental sync, a `readPage` error with code `SOURCE_CHANGED` and `retryable: true` (the plugin read the item again and it is still changing upstream) no longer rejects the whole sync when the selected snapshot holds that item under the same page ID: the item keeps its previous version (retained, NOT verified for a live publication, so `SOURCE_PAGE_NOT_REREAD` refuses publishing it until a later sync reads it) and the attempt carries a `SOURCE_ITEM_DEFERRED` warning with the plugin's message. A new item, a requested scope, a sync without an incremental base, or a page whose retained copy must be re-read (a link to a changed path, a corrupt base) still rejects the sync. `src/sources/deferral.ts`.

*Incremental sync:* additive, optional API fields; plugins that do not set them read every item as before (the result now carries a `scope` report naming the fallback reason).

- **`ItemDescriptor.fingerprint?: string | null`** (listItems; 1–200 printable ASCII): a digest of **every** upstream input readPage and readMedia use for the item — document bytes and location, whatever the page result depends on (IDs shown in origins, `observed`, duplicates), the bytes of every media file the document can reference under any dialect, and the operation limits the plugin's own checks use. Same plugin, package and normalization version, settings and credentials plus the same fingerprint must mean the same page result and media bytes. A coarse revision (Drupal's `changed`) is **not** a fingerprint.
- **`MediaReference.fingerprint?: string | null`** (readPage): equal value means equal bytes from readMedia.
- **`ItemDescriptor.modifiedAt?: string`** (listItems; a date-time, at most 64 characters): when the item was last modified upstream. Shown only (the `claimants` of a duplicate page path); never part of identity, scope or fingerprints.
- **`capabilities.dialects?: string[]`** (2026-11-19): the authoring dialects the plugin's Markdown can carry (only `blocks-v3` today). The shipped plugins without it (google-docs, drupal) are the ones a site with `authoring: blocks-v3` refuses (`content/site-code.ts`, guarded by `test/plugins/dialects.test.js`).
- **`capabilities.concurrentReads?: 1–8`** (default 1): how many readPage/readMedia operations of one scan the engine may run at once; the plugin declares what its upstream's rate limits allow. The engine still commits items in item order, so snapshots and reports do not depend on timing.
- **`capabilities.scopedListing?: boolean`** (F1, 21 November 2026): `beginScan({ kind: 'items', nativeIds })` can list the named items without listing the whole source. The engine asks for it only for a requested scope with a usable base snapshot. A plugin that did list the named items alone answers `ScanHandle.listed: 'scope'`: the engine keeps every other item of the base as it is (unlisted: not read, not confirmed, so not verified for a live publication; a live publish of such a page syncs it by ID first) and removes a named item that is not listed. Without `listed`, the listing is taken as complete (a plugin may list everything for an items scope). Whatever a partial listing cannot decide (a fallback of the scope plan, a kept page that links to a changed path) makes the engine list everything after all.
- **Engine behaviour.** A sync without `scope` is incremental by default (`SyncOptions.incremental`, `foliwake source sync --full` turns it off). On the base (the selection captured at accept, compatible as for a scoped update: plugin, versions, configuration digest, read mode, access principal, recorded default dialect), an item whose listed fingerprint equals the base's recorded one is kept with its document, media, revision, locations, `observed` and plugin diagnostics, and is **confirmed**; others are read through the scoped path (new, changed, moved, removed and link-closure rules unchanged). A read page takes a media file from the base when its media fingerprint equals the recorded one and the file still matches the base manifest digest. Every check of the full path still runs over the merged result (identity, ownership, paths, `SOURCE_MEDIA_INCOMPLETE`, limits). The resulting snapshot equals a full read of the same upstream (test: `test/plugins/google-drive-markdown/incremental.test.js`). Not usable (no base, no record, incompatible, no fingerprints listed or recorded, changed dialect): every item is read and `scope.fallback` names why (`SCOPED_*`, `INCREMENTAL_NO_FINGERPRINTS`, `INCREMENTAL_BASELINE_NO_FINGERPRINTS`, `INCREMENTAL_OFF`).
- **Snapshot format.** The manifest and snapshot identity are unchanged. The acquisition record (`acquisition.json`, sidecar) gains `fingerprints: { authoring_default, items: {native → fingerprint}, media: {file → fingerprint} }` and `confirmed_by: {native → sequence}`. Publication verification (`notRereadItems`, SOURCE_PAGE_NOT_REREAD): an item is verified when `read_by` **or** `confirmed_by` equals the selection's sequence. An item kept by a requested scope on a coarse revision stays unverified, as before. A malformed new field makes the record unusable (fail closed).
- **Trust.** A fingerprint is the plugin's attestation inside the job's own scan, under the same credentials; it is not caller evidence (`mediaEvidence` stays disabled). It must change whenever the bytes the plugin would return change, as far as the plugin can see them. google-drive-markdown: an item's fingerprint hashes the Markdown **bytes it downloaded** in this scan (SHA-256), never Drive's MD5; images are covered by Drive's `sha256Checksum` (with size and file ID), and a referenced image without one leaves the page and that image without a fingerprint (read and downloaded in every sync). Downloads are verified against `sha256Checksum` when Drive lists it, else against `md5Checksum`. Media fingerprints go through the engine's credential check like every other stored field.
- **`ItemDescriptor.editFingerprint?: string | null`** (listItems): what `fingerprint` covers, for the check of waiting edits only. A sync records it for the items it read (`acquisition.json`, `edits`) and keeps no item by it. git-markdown lists it without a Drive art folder.
- **`SessionContext.ignoresPath?: (path) => boolean`**: whether the source's path mappings leave a document out, so that a plugin need not look into one the engine drops unread.
- **Waiting edits** (`sources.pending`, `src/sources/pending.ts`). Listed items are compared with the selected snapshot by these fingerprints, else by revision. `unknown` (known after the fetch) wherever equality is not proven: another revision of a pinned source without a fingerprint on both sides, an item whose inputs no fingerprint covers although the plugin lists fingerprints, and every item of a snapshot made from another binding, configuration, plugin or normalization version. The table files collections read from a pinned source are read through `readTableFile` and compared by the raw table a sync would keep; each one that differs is an entry with `table: true`.
- **Errors.** A rejection names its first error with file and line; an error raised after a recorded page error is listed after it, never instead (`src/sources/job-errors.ts`).

*Media outside the pinned revision: git-markdown's Drive art folder.* No API change; it fixes how an `immutable-revision` plugin may serve media that is not part of its pinned revision.

- **Revision.** Such a media result has `revision: null` (accepted by the engine for `immutable-revision`; a non-null revision must still be the pinned one). The snapshot pins the bytes; the plugin names the upstream file in the page's `observed` values (git-markdown: `drive_art_<n>`, JSON rows `[path, fileId, sha256Checksum, md5Checksum, size, headRevisionId]`), which the engine stores with the snapshot item. Preview and publication of that snapshot deliver exactly those bytes.
- **Consistency.** The plugin accepts only bytes that match the listing of its own scan (Drive's `sha256Checksum`, else `md5Checksum`). Newer bytes are never served under an older listing: it downloads again a bounded number of times, then fails with retryable `SOURCE_CHANGED`. The item and media fingerprints of that scan name the same listing.
- **Fingerprints.** An item fingerprint covers the external media as for any other upstream input (file ID, `sha256Checksum`, size and revision of every image the document can reference, under any dialect); an image without `sha256Checksum` leaves the item without one. Because the item revision is the commit, a new commit reads every page; an unchanged external image is then taken from the base by its media fingerprint.
- **Binding.** The external folder is not part of the binding: the binding guards what native IDs mean, and they come from the commit. Another folder changes the configuration digest (no base for the next sync).
- **Trigger.** A change of the external media alone does not change the pinned revision; nothing starts a sync for it (`website/reference/limitations.md`).
- **Art keys.** A page may reference `art:<key>` (content-components.md §5.2 rules 10–12). `foliwake/plugin-helpers` gives `artReferences(markdown, { authoringDefault })` (the valid keys of a document, each once) and `ART_FOLDER`, `artFileOf(variant, key, ext)`. A plugin that serves keys offers, per key, one media reference per variant it knows, named by the path of `_art/<variant>/<key>.<ext>` relative to the document (an ordinary local media name, so `materializeMedia` writes it there); the engine picks the page's country at compile time. An unknown key is the plugin's page error at its line (`CONTENT_IMAGE_NOT_FOUND`). git-markdown resolves keys by Drive file ID through two layered manifests (format `foliwake-art/1`): the shared library `art-library.json` at the root of the Drive art folder and the repository's `art-manifest.json` (its entries win per key and variant); the item fingerprint covers every variant of every key the page can reference, and `observed` records each variant (`art:<variant>:<key>`) and the library file.

## 7. Errors, limits and dashboard

Every diagnostic includes code, severity, operation, source ID, optional native item ID, origin location when available, safe message, fix guidance and retryability. any stored field of a result (native ID, revision, document path, title, origins, binding, media names, Markdown) that contains a credential value makes that item `SOURCE_INVALID_OUTPUT`; it is never stored or published. Standard codes include `SOURCE_CONFIG_INVALID`, `SOURCE_PLUGIN_UNAVAILABLE`, `SOURCE_API_INCOMPATIBLE`, `SOURCE_UNAUTHORIZED`, `SOURCE_FORBIDDEN`, `SOURCE_UNAVAILABLE`, `SOURCE_RATE_LIMITED`, `SOURCE_CHANGED`, `SOURCE_UNSUPPORTED`, `SOURCE_LIMIT_EXCEEDED`, `SOURCE_CANCELLED` and `SOURCE_INVALID_OUTPUT`. An explicit missing-item result may carry `SOURCE_ITEM_MISSING`. A connection that may not use an API an optional operation needs (a missing OAuth scope, the provider's API switched off) is `SOURCE_SCOPE_MISSING` *(2026-12-21)*, with the reconnect step as its fix; it fails that operation only. Preserve existing content/media validation codes. Provider details must be redacted; raw response bodies and credential-bearing URLs are not diagnostics.

*What redaction covers, concretely.* Secrets known to the engine (configured credential values and values registered with `registerSecret`) are replaced by `[redacted]` in plugin diagnostics (every string field), `RedactingLogger` lines, messages of exceptions thrown by plugin methods (message only — never the stack or a nested `cause`), engine messages, attempt rows and their stored diagnostics, `SyncResult`, `foliwake source sync --json` and CLI output. In plugin-originated text (diagnostic `message`/`fix`, logger lines, exception messages) and in `op.fetch` errors, the path and query of every `http(s)` URL are also removed (scheme, host and port stay); engine messages that name a source identifier (such as a binding) keep it. Stored identifiers (native IDs, revisions, bindings, document paths, titles, origins, media names, Markdown) are never rewritten: a secret in one makes the item `SOURCE_INVALID_OUTPUT`; normal page paths and source identifiers are kept. **Not covered:** arbitrary trusted-plugin behaviour (writing a token to its own files, sockets or `console`, spawning processes), process memory and core dumps, output of processes the plugin starts that it does not hand to the engine, and secrets the engine does not know (not registered). A temporary access URL (e.g. Google `contentUri`) must not reach stored metadata or published content; the engine cannot guarantee that for arbitrary plugin code, so such connectors need their own rules and tests.

Define finite request/page/byte/time budgets per operation. Honor cancellation during pagination, fetch and retries. Respect bounded retry-after delays; do not retry authentication/validation errors indefinitely. A plugin exception becomes a source-scoped failure and cannot be interpreted as successful empty content.

The dashboard consumes validated descriptors and capabilities from the server registry. It renders configuration fields and credential references without bespoke browser code for every provider. Show separately:

1. Package installed and API compatible, or unavailable with reason.
2. Source configured/enabled and configuration revision.
3. Connection check outcome, target/revision and timestamp, or never checked.
4. Last successful sync, selected snapshot and latest failure/staleness, or never synced.

Saving settings does not run a connection check, sync, preview or publication. A successful check does not mark content synchronized. Planned providers may appear in a separate informational catalog; they cannot be activated until installed, compatible and integrated. The dashboard provides the configuration and check UI. Public/admin/preview security boundaries remain unchanged.

## 8. Conformance kit

The plugin API package delivers the versioned TypeScript declarations, runtime validators, a descriptor example and normalized page/media/location fixtures; the local Markdown reference plugin and a reusable conformance harness accompany them. A third-party author must be able to implement the interface and run this kit without changing Foliwake's publisher, origin or dashboard.

The kit must test:

- Invalid config, missing/incompatible registration, malformed plugin output and safe credential/error handling.
- Stable identity across rename/restart, duplicate discovery items, pagination completeness and mount/path collisions.
- Consistent pinned revision or honest observed-current behavior, changes during fetch and media changes despite unchanged document revision.
- Missing versus unavailable versus empty discovery; cancellation, rate limits and finite work budgets.
- Partial media/read failures, interrupted sync and late completion never selecting partial or obsolete snapshots.
- Byte-identical legacy Markdown/HTML/releases; plugin isolation across two sites and sources.
- Sync/check/config changes leave preview/live unchanged; explicit selected publication and offline rollback retain existing guarantees.
- A minimal fixture community plugin registered without a hard-coded provider switch in the engine/UI. Fixtures establish protocol conformance, not real-provider authentication/fidelity.

*Test fetch:* `Fixtures.fetch` (optional, **test-only**) replaces `op.fetch` in every operation the kit drives, so remote connectors with fixed endpoints can run the kit on in-memory fixtures; only the kit reads it (it wraps the plugin's session), and production syncs always use the approved fetch. with `Fixtures.fetch` the kit also provides `op.reportRateLimit` with the engine's rules — only a Response its fetch returned in that session is accepted (a foreign one is refused with a TypeError), with the same validation, scope and block merging on a test ledger of the session, and a block in force makes the kit's fetch throw `SOURCE_RATE_LIMITED` with `retryAfterMs`; the kit's direct `readPage` calls pass the revision the item was listed with as `expectedRevision`. `foliwake/plugin-testing` exports the engine's own result validators and `parseObjectSchema`/`validateSettings` (shape checks, not behaviour); `foliwake/plugin-helpers` adds `validateGeneratedPage`, which runs the engine's real page validator (no second rule set) over one generated page.

*Fixture notes:* `FixtureSource.operator` passes `allowPrivateHosts`/`httpsPorts` exactly like a site configuration. `makeEmpty` must keep the configured location (e.g. a subfolder): a missing location is `SOURCE_CONFIG_INVALID`, not an empty answer. The former Git-transport parts of the kit (`Fixtures.egress`, `Fixture.egress.caFile`, the LINUX-ONLY skips and the platform-gate case) and the test-only `createTestGitLauncher`/`createTestGitEgress` are removed with the transport; a plugin that needs `requestEgress` now fails the kit's session case with `SOURCE_UNSUPPORTED`.

*Further kit rules:*
- The direct-session context has `registerSecret` with the engine's semantics (≥ 8 characters, ≤ 64 values, idempotent); the kit redacts the session's logs like the engine and fails when a credential or registered value appears in logs or diagnostics.
- The configuration case checks only what the engine reports (problems, codes, messages), never the fixture's own input settings.
- **Partial media failure:** a diagnosable error (`severity: 'error'`) from `readPage` **or** `readMedia` whose `nativeId` names the page with the broken media (the plugin's own code; `SOURCE_MEDIA_INCOMPLETE` is not required); the incomplete snapshot is not selected and the previous selection stays unchanged. `Fixture.breakMedia` may resolve to that page's native id. A failure must be returned as `{ kind: 'error', nativeId, diagnostic }` to be tied to the page — a thrown exception is reported by the engine for the whole sync (`nativeId: null`).
- **Empty vs unavailable** are separate cases: an existing, reachable, empty location is a successful empty discovery (selected, with the engine's `SOURCE_EMPTY_DISCOVERY` warning); an unavailable location or an access error never counts as empty and never selects.

Connector work builds against the same contract version; shared contracts, configuration, snapshots and publisher integration stay with the engine. Drupal is a separate bounded connector, and combined acceptance of a set of connectors waits for each one's real-source evidence.

No marketplace, arbitrary upload, cross-source composition within a page, write-back, polling/webhooks, new template engine or automatic live publication is included.
