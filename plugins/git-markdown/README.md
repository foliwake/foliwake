# @foliwake/git-markdown

Foliwake content-source plugin. It reads Foliwake Markdown pages and their local images from one branch of a GitHub or GitLab repository. Each sync is pinned to one commit.

The plugin has no transport of its own. The Foliwake engine resolves the branch, then downloads and verifies the files (`requestRepository` / `op.repository`, a draft API). The plugin never runs git, opens a connection or writes a file. With `driveImages`, images below the art prefix are read from a Google Drive folder through the engine's approved `op.fetch` (see below).

**Status:** private GitHub repositories verified; see website/guide/connect-git.md for the user guide.

Shipped with the engine: a checkout (`pnpm install`) and the Docker image install it as a workspace package and the engine's default `foliwake.plugins.json` registers it. In an explicit registry file select it with `{"shipped": "git-markdown"}`; `{"package": "@foliwake/git-markdown"}` loads a copy installed next to that file instead, with no fallback. See [plugin contract §2.1](../../docs/contracts/content-source-plugins.md#21-deployment-registry-foliwakepluginsjson). License: Apache-2.0 ([LICENSE](LICENSE)).

## Configuration

```jsonc
{ "id": "docs", "plugin": "git-markdown", "owns": ["/docs"],
  "settings": { "repository": "https://github.com/acme/site-content", "branch": "main", "subfolder": "handbook" },
  "credentials": { "token": "DOCS_GIT_TOKEN" } }   // the NAME of an environment variable, never the value
```

| Setting | Meaning |
|---|---|
| `repository` | The https address of the repository. It must not contain a user name, token, query or fragment. GitHub addresses have the form `owner/repo`; GitLab addresses are `namespace/…/project`. |
| `branch` | The content branch. It is resolved to one commit per sync. |
| `subfolder` | The folder that holds the pages. Empty means the repository root. |
| `provider` | `auto` (default): `github.com` is read as GitHub and `gitlab.com` as GitLab. Use `gitlab` for a self-managed GitLab. No other host is supported, including GitHub Enterprise Server. |
| `username` | Optional. The user name sent with the token for Git over HTTPS. The default is `x-access-token` for GitHub and `oauth2` for GitLab. It is passed only inside the engine request (`auth.username`) and is used only when a token is set. |

## Tokens

- **GitHub:** a fine-grained personal access token with `contents: read`.
- **GitLab:** a personal, project or group access token with `read_api` and `read_repository`.

**GitLab deploy tokens are not supported.**
- The engine reads branches over Git smart HTTP. That request uses HTTP Basic with `username:token`, and a deploy token works there.
- Listings, file contents and archives come from the GitLab REST API, sent as `Authorization: Bearer <token>`. GitLab documents: "Deploy tokens can't be used with the GitLab public API."
- A sync with a deploy token therefore fails at the first REST request. Supporting deploy tokens would need an engine change, for example a Git-protocol tree and blob fetch.

## Behaviour

- **What counts as a page:** every non-hidden `*.md` file below the folder. The native ID is the front-matter `id`. A file without a valid `id` is reported as an error; it is never dropped.
- **Hidden paths:** a path is hidden when any segment below the configured folder starts with `.`. Hidden paths are not downloaded and are never pages. If a page references a hidden image, the engine rejects the page with `CONTENT_IMAGE_PATH`.
- **Submodules:** they are never fetched.
  - An unused submodule produces a warning in the log.
  - An image that a page references inside a submodule is an error. The snapshot is then not selected.
- **Symbolic links:** they are never followed. A linked `.md` file is an error item. A linked image, or an image behind a linked folder, is `CONTENT_IMAGE_NOT_FOUND`.
- **Git LFS pointers:** reported as `SOURCE_UNSUPPORTED` (pages, images and data files alike).
- **Data files:** see [below](#data-files-geojson-mp3-companions).
- **Engine failures:** `code`, `retryable` and `retryAfterMs` are passed on unchanged.
- **Cancellation:** `SOURCE_CANCELLED` is reported with `retryable: false`, like the engine's own cancellation. A cancelled job is never retried automatically.

## Data files (GeoJSON, MP3, companions)

Only on a site with the `files` setting. The engine tells `create()` the site's data extensions
(`SessionContext.dataExtensions`) and every `readPage` the same list (`ReadPageRequest.dataExtensions`).

- **Download filter:** the plugin adds `dataDownloadExtensions(dataExtensions)` from `foliwake/plugin-helpers` to its
  `include` list: the data extensions, `.json` (companion records, narration sidecars), `.ptr` (pointer files) and
  the last extension of each companion kind (`.zip` of `.shp.zip`). Without the setting the request is exactly the
  images-only list.
- **What a page offers:** `dataMediaFiles` from the plugin helpers, the same function local-markdown uses: each data
  link (its committed pointer `<file>.ptr` in its place when there is one, never the real file beside it), an MP3's
  narration sidecar and the companion record when the commit has them, then the companion files the record names. A
  data link to a missing file is still offered; `readMedia` reports `CONTENT_DATA_NOT_FOUND`.
- **Types and limits:** `dataMediaTypeOf` and `dataLimitOf`, before a file is read: a data file is held to its
  kind's default ceiling (50 MB for GeoJSON and text, 200 MB for an MP3, 2 GB for an indexed file), a companion to 5 MB,
  a record to 64 KB, a sidecar to 4 KB (`CONTENT_DATA_TOO_LARGE`); a class limit at or above the job's media limit (20
  MiB by default) is the job's limit (`SOURCE_LIMIT_EXCEEDED`). The plugin is not told the site's own limits: the engine
  then holds each acquired data file to its kind's limit on the site (`CONTENT_DATA_TOO_LARGE`, naming the
  installation's ceiling). A record that is too large is offered unread (no companions from it) and refused by
  `readMedia`.
- **Refused like images:** LFS pointers, submodules, symbolic links and hidden paths, with the data file's own code
  and fix. The engine then checks every file again (kinds, companions, sha256) exactly as for a local folder.
- **With `driveImages`:** data files are always read from the commit (never routed to Drive); a data link inside the
  Drive art folder or `_art/` is a page error (`SOURCE_UNSUPPORTED`). `.json` is requested once for both the art
  manifest and the records.

## Waiting edits

`foliwake source pending` and the Pages screen name the pages a commit changed, not every page after every commit. For
that check only, each page of a source without `driveImages` lists an `editFingerprint` (`src/lib/fingerprints.ts`): the
Markdown bytes and path, the operation limits, the Git entries of every image it can reference, and its data files (the
pointer in the place of the file when the commit has one) with an MP3's narration sidecar. A sync records it and keeps no
page by it. A page has none when one of its data files has a companion record (the companions are known only by reading
it): after another commit such a page is counted as unknown.

## Images from a Google Drive folder (`driveImages`)

Text in Git, art in Drive. Optional settings:

| Setting | Meaning |
|---|---|
| `driveImages.auth` | `service-account` (credential `serviceAccountKey`: the JSON key) or `oauth-refresh-token` (`oauthClientId`, `oauthClientSecret`, `oauthRefreshToken`). The same names as google-drive-markdown. Scope `drive.readonly`. |
| `driveImages.folderId` | The Drive art folder, shared with the account (Viewer). |
| `driveImages.prefix` | Folder path below the pages folder that maps to the Drive folder. Default `art`. |

- **Mapping:** an image handle (subfolder-relative path) below `<prefix>/` is read from the Drive folder by the rest of the path, one folder listing per level and per scan (`src/lib/drive-images.ts`). Every other image comes from the commit. The engine sees an ordinary relative image: the bytes are written into the snapshot at that path and go through the normal media pipeline (`/media/<sha256>.<ext>`).
- **Verification:** a download is accepted only with the checksum the listing gave (`sha256Checksum`, else `md5Checksum`). A mismatch (a file still being saved) is downloaded again, up to 3 downloads 4 s apart (`createPlugin({ settle })` changes this in tests), and never accepted under a newer listing; then `SOURCE_CHANGED` (retryable). Drive's `mimeType` is not trusted; the extension types the image.
- **Errors:** missing, case-different or trashed → `CONTENT_IMAGE_NOT_FOUND` at the page and line; two items with one name, a file without checksum (a Google file) → `SOURCE_UNSUPPORTED`; a shortcut → `CONTENT_IMAGE_NOT_FOUND`; too big → `SOURCE_LIMIT_EXCEEDED`; a folder that is missing or not shared fails `checkConnection` and the scan with the Drive code (`SOURCE_UNAVAILABLE`, `SOURCE_FORBIDDEN`, `SOURCE_UNAUTHORIZED`, `SOURCE_RATE_LIMITED`).
- **Media revision:** `null` (a Drive file is not part of the pinned commit). The snapshot pins the bytes, and the page's `observed` values `drive_art_<n>` record, per image, `[path, fileId, sha256Checksum, md5Checksum, size, headRevisionId]`, stored in the snapshot manifest with the item. Preview and publication use that snapshot.
- **Incremental sync** (`src/lib/fingerprints.ts`): only with `driveImages`, items list a fingerprint (`gm-art1:…`) over the Markdown bytes, its path, the limits, the prefix and every image the page can reference (Drive: file ID, `sha256Checksum`, `md5Checksum`, size, `headRevisionId`; Git: the tree entries on the path). Drive images get the media fingerprint `drive-sha256:<sha256>:<size>:<fileId>`. So a sync of an unchanged commit and folder keeps every page and downloads nothing, and after a new commit an unchanged Drive image is taken from the base snapshot. An image without `sha256Checksum` leaves its page and itself without a fingerprint (read and downloaded every sync). Without `driveImages` a sync reads every page: the engine's copy of the commit is cheap to read again.
- **Committed art:** files committed below the prefix are ignored: a log warning names them, and a page that references one gets the warning `CONTENT_IMAGE_IGNORED`. The engine still downloads them (its `include` filter has no path exclusion).
- **Secrets:** the Google code (token provider, approved `op.fetch`, runtime secrets, Drive client) is `@foliwake/google-docs`, loaded only when `driveImages` is set. Every part of a service-account JSON key (private key, key ID, PEM body lines and their escaped forms; `constituentSecrets` of `@foliwake/google-docs/secrets`, shared with google-drive-markdown) and every access token is registered with `registerSecret` before any request.
- **Binding:** the Drive folder is **not** part of the binding (decision 2026-11-29): the binding guards what native IDs mean, and they come from the commit only. Another `folderId` or `prefix` changes the configuration digest, so the next sync reads every page and downloads every image.
- **Trigger:** a Drive-only change starts no sync; run a sync (or schedule one).
- **Local copy:** `foliwake art pull --source <id> [--to <dir>]` (engine CLI, `src/sources/art-pull.ts`) copies the whole art folder for `foliwake dev`, `page check` and editors, with the same settings, credentials, scope and checksum checks (`src/lib/art-tree.ts`, exported as `@foliwake/git-markdown/art-tree`; it writes no file itself). Incremental by a manifest in the target folder; it never writes or removes anything outside the target, refuses a target that is a symbolic link, and never removes a file it found already in place (adopted).

### Art keys (`art:<key>`)

Stable references by meaning: `![alt](art:watering/can-near-bed)` (engine contract content-components.md §5.2 rules 10–12). The engine resolves a key in `_art/<country>/<key>.<ext>`, else `_art/default/…`, of the snapshot by the page's `country` field. This plugin fills `_art/` from two layered manifests (`src/lib/art-manifest.ts`, format `foliwake-art/1`):

| Manifest | Where | Setting |
|---|---|---|
| shared library | a file at the root of the Drive art folder, shared by every source (country, repository) that uses the folder | `driveImages.library`, default `art-library.json` |
| the repository's own | a path below the pages folder, in the commit (downloaded with `*.json` when `driveImages` is set) | `driveImages.manifest`, default `art-manifest.json` |

- Entry: `{ "drive": "<fileId>", "sha256"?, "md5"?, "size"?, "type"? }` under `default` or a country code. The own manifest wins per key and variant. A manifest without `art` (the older path list) adds no key.
- Resolution by Drive file ID (`src/lib/art-keys.ts`): a pinned entry (`sha256` + `type`) needs no Drive request until its bytes are read, and the bytes must match; an unpinned one is read with `files.get` per scan (checksums must match any pinned one: `CONTENT_ART_MISMATCH`). readPage offers every variant of every key at `_art/<variant>/<key>.<ext>` (handle `art:<variant>:<key>`); an unknown key is the page's `CONTENT_IMAGE_NOT_FOUND` at its line; a manifest that cannot be parsed is `SOURCE_CONFIG_INVALID` for each page that uses a key.
- Scope (`src/lib/art-scope.ts`): before a variant's bytes are read (sync or `art pull`), its Drive file must lie inside the art folder: its parents chain (at most 32 folders) must reach `folderId` or a folder the scan listed below it. Otherwise the key is the page's `CONTENT_IMAGE_NOT_FOUND` ("not inside the Drive art folder") and nothing is downloaded; `art pull` skips the key. The parents of an unpinned entry come with its `files.get`; a pinned entry costs one `files.get` at download time; each other folder costs one `files.get`, cached per scan.
- Fingerprints cover every variant of every referenced key; `observed` records `art:<variant>:<key>` rows and the library file (`library`). The library is downloaded once per sync (its bytes decide the keys); unchanged pictures are not.
- `_art/` is reserved with `driveImages`: a relative path into it is `SOURCE_UNSUPPORTED`; committed files there are ignored with the committed-art warning.
- `foliwake art pull` writes every variant into `<root>/_art/` (`--country` limits it), for `foliwake dev` and `page check`.

## Identity (binding) and rate limits

- **Binding:** the binding is `https://<host>/<path>` plus `#<subfolder>`.
  - The host is lower-cased. The path keeps its case exactly as configured.
  - GitHub and GitLab both resolve a case variant of a path to the same repository; the anonymous real check in this repository confirmed this on 2026-10-21. A case-only change of the path is still a **different binding** (`SOURCE_BINDING_CHANGED`). This is deliberate: identity is never silently folded.
- **Shared host rate ledger:** blocks are recorded per host family and per account principal. The principal is an HMAC of the configured token.
  - A **host-wide** block, such as a 429 without account evidence, binds every token.
  - An **account-level** block, where the window is exhausted, binds only that token's principal. A new or rotated token of the same account can therefore get a different principal in the ledger. This limitation is accepted (an approximation).

## Source layout

The connector is written in TypeScript against the plugin API types (`foliwake/plugin-api`, which re-exports
`@foliwake/plugin-api`): `src/index.ts` (the package entry) and `src/lib/*.ts`, one concern per file (`descriptor.ts`, `plugin.ts`, `session.ts`, `folder-index.ts`,
`read-page.ts`, `read-media.ts`, the settings files, and the Drive art files). The engine build (`pnpm build`,
`CONNECTOR_PACKAGES` in `src/bootstrap/stamp.js`) compiles it to `dist/` after the engine; the package exports
`dist/index.js` and `dist/lib/art-tree.js`.
