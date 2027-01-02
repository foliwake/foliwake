# Releases and Delivery Contract

Status: **specification, implemented by the engine.** Behavior marked *proposal* or *not measured* is a default that has not been verified.

Scope: the later publication boundary for the local Markdown + plain JS/CSS model. The Markdown grammar, HTML output, component module contract and component asset descriptor belong to [content-components.md](content-components.md) ; section 10 lists what this document assumes from it.

Conventions in this document:

- IDs such as `cr_example_01`, digests such as `sha256:EXAMPLE_BODY_Q_1` and storage tokens such as `<opaque-token-7>` are **placeholders**. They are not real hashes, and no timestamp or duration in the examples is a measurement.
- "Store" means one S3-compatible object store. "Origin" means the small Foliwake HTTP server. "Publisher" means the single publisher process that holds workflow state in SQLite.
- MUST/SHOULD are used for contract requirements; "proposal" marks a default that may change after tests.

## 1. Two delivery paths

~~~text
Local slice:
  working-directory Markdown + JS/CSS → local server → browser

Publication and delivery:
  publish → immutable artifacts → live-reference CAS → durable purge retry
  browser → CDN → origin → selected storage artifacts
~~~

**Local slice.** The local server reads current files from the working directory on each request, including uncommitted changes. It creates no release records, no SQLite rows and no storage objects. It binds to loopback, sends `Cache-Control: no-store`, and needs no Git push, credentials, store or CDN. Nothing in sections 2–9 is a prerequisite for the local slice.

**Publication path.** Everything that can be served publicly is first written as an immutable artifact. Only then is one small mutable object, the live reference, switched with a compare-and-swap (CAS). Cache invalidation happens after that and is retried durably. The origin serves from storage alone.

## 2. Storage layout (proposal)

~~~text
blobs/sha256/<hex>                    immutable  generated HTML bodies
media/<hex>.<ext>                     immutable  media of preview and live alike (one object per hash); origin-gated
content-releases/<cr-id>.json         immutable  content release records
code-releases/<cd-id>.json            immutable  code release records
code/<cd-id>/...                      immutable  code release asset directory
site-releases/<sr-id>.json            immutable  site release records
indexes/sha256/<hex>                  immutable  query index objects (§3.7)
sitemaps/sha256/<hex>                 immutable  sitemaps (§3.7)
sitemap-manifests/sha256/<hex>        immutable  the list of parts of a sitemap of site.yaml (§3.7)
refs/live.json                        MUTABLE    live reference (CAS only)
preview/...                           immutable  preview-only bodies, Markdown, records; media of older previews
refs/preview.json                     MUTABLE    preview reference (CAS only)
~~~

- Immutable keys are written with create-only conditional writes (`If-None-Match: *`). A 412 on retry is resolved by reading the object back and comparing its application digest; equal means success, different means a bug (stop).
- Unselected drafts stay in the working directory or, previewed, in the preview: their bodies and Markdown under
  `preview/`, their media at the shared `media/` keys (no-copy amendment below), public only once a live release
  lists them (§2.1). Preparing a selected publish may upload its bodies and media to immutable keys, but uploading
  does not authorize public delivery. Public routes never read `preview/` or `refs/preview.json`.
- The backing store is private: browsers and the CDN access assets through the origin, never through a public bucket URL. Media enters `media/` during preparation; public eligibility begins only when a site release referencing it successfully commits. Section 2.1 defines this gate independently of SQLite.
- Nothing is deleted in the MVP. Destructive garbage collection is deferred (09 §2).
- **No-copy amendment (2026-12-13, file layer).** Media keys are shared by both channels: a preview stores
  an image variant, a reference image or a data file at `media/<sha256>.<ext>`, the key a live release lists, and a
  preview entry lists that key. Preview and live therefore hold one object per hash; publishing a reviewed preview
  copies no media and sends none of its bytes again (the publisher asks the store for the object's size with `head`
  first, §9). `FOLIWAKE_VERIFY_EXISTING=1` reads back instead every existing shared media object (`media/…`) the
  operation relies on (uploaded, kept, inherited from live, also from a preview this state database made) and
  compares its SHA-256; no size and no ETag `304` stands in for that read. Objects under `preview/` (bodies,
  Markdown, and the `preview/media/…` of older previews) that a preview this state database made names stay
  trusted without a read: that preview verified them by their SHA-256 when it stored them. `head` is optional in
  the store port: every built-in store has it. A store without it gets no size shortcut: a key the base release
  references is checked first and reused when it holds the same bytes, any other gets the bytes again through the
  create-only write (412, then read back). After a live commit the publisher asks `head` again for every key it
  skipped by size. A key that is gone is reported as `RELEASE_OBJECT_MISSING` and a key whose check failed as
  `RELEASE_OBJECT_RECHECK_FAILED`, in the result's message and its `objectWarnings` (the integration API's
  `warnings`). The commit stands and the
  command exits 0: the release is live and answers `503` for a missing object until the same bytes are put back
  at that key (its name is their SHA-256), for example from a backup; publishing the same pages again is a
  no-op and does not restore it. Nothing in Foliwake deletes stored objects. The recheck runs in the publishing
  process only: when the commit's outcome was unknown and a later `operation recover` confirms it, the skipped
  keys are not known any more and nothing is rechecked ([engine limits](../engine-limits.md)).
  Stored is not public: §2.1 is unchanged, so a file stored for a preview answers `404 no-store` on live until a
  committed live release lists it. Bodies and Markdown keep their `preview/` keys. Entries of previews written before this amendment list
  `preview/media/<sha256>.<ext>`; those keys stay valid: the preview origin reads the key an entry lists (the
  shared one first), a selected-page update keeps such entries, and a migration commit copies such objects to
  live as before. Nothing is migrated or deleted.
- **Storage move amendment (2026-12-06).** A move of a site's storage (`sites.moveStorage`) copies every key of
  the bucket to an empty bucket of the same site (write-once keys create-only while the site is in use, refs last
  under the site's deploy lock and state lease) and checks each by its own SHA-256 read back; it never deletes or
  rewrites a key of the old bucket, which stays a complete, dormant copy. In the new bucket it deletes only refs
  the old bucket no longer has, and objects it wrote itself that read back wrong. `site.json` and `_probe/` are
  never copied: the move writes the new bucket's own `site.json`.

### 2.1 Public asset eligibility

The current `refs/live.json` and the site-release `parent` chain rooted there are the evidence of successful commits. An uploaded site-release record outside this chain is only prepared; listing object keys is not evidence of publication.

- `/media/<hex>.<ext>` may return bytes only if the key appears in an entry's `media` list in a content release referenced by at least one site release on that committed chain. Since 2026-11-16 a media key may be an `.svg`: an inline reference image (content-components.md §3.7) copied from a code release. It is served as `image/svg+xml` with the same `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox` as an SVG code file; an SVG picture of the media catalog ([media-catalog.md](media-catalog.md) §8.3) is such a key too, with the same headers. Pictures beside a page stay raster (§5.2 of the content contract).
- **Data files (amendment 2026-12-12).** On a site with the `files` setting, a data file a page links and the
  companion files of its record are media too: stored as they are at `media/<sha256 of the bytes>.<ext>` (on both
  channels since the no-copy amendment of §2) and listed in the entry's `media`, so the rules above apply
  unchanged. Served with the media type
  of `@foliwake/release-formats/data-files` (`application/geo+json`, `audio/mpeg`, `text/csv`, `application/json`,
  `text/plain`, `application/vnd.foliwake.fwix`, `video/mp4`, `application/zip`), with `nosniff` and the immutable
  cache; a `.zip` companion also with `Content-Disposition: attachment`. A companion file is in no HTML, but it is
  public at its address to whoever knows its hash. For a format that takes ranges (registry v2 amendment below), one
  byte range is answered `206` where the origin streams assets; the store-read origin sends the whole file.
- **Kinds registry v2 amendment (2026-12-13).** Each row of `DATA_FILE_FORMATS` (`@foliwake/release-formats/data-files`)
  carries the type and the delivery of one stored format: `range`, `rangesOnlyAbove` (the size above which a file is
  sent in parts only, §8.6.8; null for every format but `.fwix`), `disposition` (`inline` or `attachment`) and
  `sandbox` (`Content-Security-Policy: default-src 'none'; sandbox`). The engine's kinds registry takes its data
  formats' types and deliveries from that table and refuses to start when they disagree. A format without `range`
  (`.geojson`, `.csv`, `.json`, `.txt`) ignores `Range` on every origin and in `foliwake dev`: the whole file, `200`,
  no `Accept-Ranges` (Varnish still answers ranges from its own copy, §8.6.2). Asset cache keys moved to format `v10`
  with this amendment, so no asset cached with the earlier headers is served again. `.mp3`, `.fwix` (an indexed file,
  added 2026-12-15; over 8 MiB by §8.6.8) and the `.zip` companion answer one range as before; no current format is sandboxed. A stored key
  keeps its format's own extension; only true aliases of one format are folded, and no data format has one yet. An
  origin deployed before a row was added serves that format without its type: deploy the origins (a Worker, the Docker
  server) before a site allows a new kind.
- **Videos (amendment 2026-12-28).** `.mp4` has a row: `video/mp4`, inline, with ranges, and `streamedOnly`: a file that
  no request holds whole in memory (what may, within a bound: media-catalog.md §8.2). An origin over a store that cannot
  stream answers `503` for one before it is read (`isNeverHeldWhole`, `@foliwake/release-formats/download-only`), as for
  a file that is only downloaded. Rows without the field are as before. A file of a code release has no such rule.
- **Files that are only downloaded (amendment 2026-12-28).** `media/<sha256>.fwdl` holds a file of any type that nobody
  checked ([media-catalog.md](media-catalog.md) §8.1). The rules above decide who is sent it; its headers are those of
  that section on every responder, never those of a data file. The read broker of a Worker answers it only once the
  committed live history lists it, not by the shape of its key. In the Worker's cache these files have keys of their own
  (`download-v1`); those of all other assets stay `v10`. The uploads for the media catalog write such objects, and the
  release of a page that links one lists it.
- `/code/<cd-id>/<path>` likewise requires a code release referenced by that chain, and `<path>` must be listed in its `files`. This also keeps prepared code releases private.
- The origin may cache **proven positive** eligibility because committed history and assets are retained. On an eligibility cache miss, it reads the current live reference and walks the committed chain (immutable records may be cached). It MUST NOT reuse an old negative result across requests. No live reference or a complete chain without a match → `404` with `Cache-Control: no-store` and no CDN cacheability. An unavailable store or an incomplete/unreadable chain → `503 no-store`, never a guessed approval.
- A commit makes its assets eligible immediately through the reference; no subsequent promotion write, SQLite update or publisher acknowledgement is required. A failed publish or lost CAS does not expose newly uploaded assets. Identical bytes already referenced by a previous commit remain public.
- Assets from previously committed releases remain eligible after a later unpublish or rollback, preserving cached pages. Preview-only artifacts never qualify through the preview reference or any branch selection/history (§3.4.1).

Acceptance check: request a known asset URL before CAS, after upload failure, and after a lost CAS race; each must remain `404 no-store` unless previously committed. After successful CAS, including a lost response followed by a publisher crash, it must return `200` without a promotion step. Verify retained access after unpublish/rollback, cold origin reconstruction without SQLite, preview-only rejection, and `503` when eligibility cannot be established. Apply these checks to both media and code; repeat through Varnish to verify that a pre-commit 404 is not cached.

## 3. Records

All records are JSON. Examples use the two-page site from the brief: `home` at `/` (hero with an image) and `questions` at `/questions` (accordion).

### 3.1 Content release

~~~json
{
  "schema": "content-release/1",
  "html_contract": 1,
  "entries": {
    "/": {
      "page_id": "home",
      "body": "sha256:EXAMPLE_BODY_HOME_1",
      "metadata": { "title": "Welcome", "components": ["hero"] },
      "media": ["media/EXAMPLE_MEDIA_ROAD_1.jpg"],
      "source_digest": "sha256:EXAMPLE_SRC_HOME_1"
    },
    "/questions": {
      "page_id": "questions",
      "body": "sha256:EXAMPLE_BODY_Q_1",
      "metadata": { "title": "Questions", "components": ["accordion"] },
      "media": [],
      "source_digest": "sha256:EXAMPLE_SRC_Q_1"
    }
  }
}
~~~

Stored as `content-releases/cr_example_01.json`.

- Keys of `entries` are normalized URL paths. `page_id` values MUST be unique within a release; duplicate IDs or paths make the release invalid (shared assumption, brief §4).
- `body` names a blob under `blobs/sha256/`. The body is code-independent: it contains no `/code/...` URL and no page shell (section 7).
- `media` lists published media keys for copying and auditing. For engine resizing, only widths retained under
  content-components.md §4.2 are uploaded and listed, including in `metadata.image_srcset` for a page image.
  An omitted encode can still exist in the local cache. With `media.resize: "cdn"`, only
  the stored file has a key. The transform URLs in `srcset` use the origin recorded in `metadata.image_cdn`.
  Existing entries and URLs remain valid. An unselected page keeps its stored widths and loading hints.
- **Page image amendment (2026-12-30).** An entry of a page with a page image, named or chosen (content-components.md
  §2.2), has beside `metadata.image` its candidates, `metadata.image_srcset`: `[{width, url}, …]`, widths ascending, as
  the media provider describes the picture; an empty list for an SVG. The URLs are the engine's own
  `/media/<sha256>.<ext>`, or those of the CDN that resizes the images (`metadata.image_cdn`), without an asset prefix.
  The record is the same in a preview entry and its live copy. It is written when a page is compiled, so an entry from
  before the amendment has none and stays valid. An entry with an image gets another digest when its page is compiled
  again, although its body, media and source digest are the same; `publish --expect` then refuses a preview reviewed
  before the engine was updated: `PUBLISH_PREVIEW_CHANGED` for a page that the preview prepared, `PUBLISH_NOT_PREVIEWED`
  for one that it only kept or copied from live. While new code waits in the preview, pages are compared by source and
  bindings, so such a page is not refused. An entry without a page image is as it was. The candidates count for the size
  of the content release record (§4.1).
- **Data files amendment (2026-12-12).** An entry of a page that links data files (site setting `files`,
  content-components.md §5.3) adds `metadata.files`: source-relative path → `{sha256, ext, kind, type, bytes,
  features?, companions?}`, each companion `{name, sha256, ext, kind, type, bytes}`. `kind` is the kind of the
  registry (`geojson`, `audio`, `text`, `indexed`) or the companion kind (`shapefile-zip`). It names no storage key: the
  key is `media/<sha256>.<ext>` on both channels (no-copy amendment, §2; `preview/media/…` in older previews), derived
  where it is needed (`src/publish/data-keys.ts`), so a preview entry and its live copy carry the same record and
  `publish --expect` compares them unchanged. The keys are in `media` like image keys. `source_digest` also covers the
  bytes of each data file, its companion record and its companions (`page-inputs/1` with a `data` map, only when the
  page has some). Pages without data links carry neither and keep their entries and digests. A release is refused with
  `PUBLISH_DATA_LIMIT` when a data file it lists is over its kind's limit on the site (`files.limits`, registry v2
  amendment of content-components.md §5.3), or when the data files it lists (each sha256 once) exceed the site's
  `files.maxReleaseBytes` (default 50 MB, at most the installation's ceiling, 1 GB unless its top-level
  `files.maxReleaseBytes` sets another). A site without `files` holds the data files its entries still list (made while
  it had the setting) to the installation's ceilings. Both are checked before the first upload of a publish, a preview
  and a migration, and again on the composition of every attempt, so a rebased composition over the limit writes nothing
  further and is not committed (the immutable uploads of an earlier attempt stay in the store, in no release). A full
  rollback and an unpublish are not checked: they restore or remove what was live. The engine's release view
  (`src/publish/release-data-files.ts`) reads this record as one row per data file and companion.
- **Pointer amendment (2026-12-14, file-layer slice 4d).** A data file whose bytes came through a pointer file
  (content-components.md §5.3) is recorded with `pointer: true` in `metadata.files`, set by the engine from its own
  resolution (nothing a client sends sets it); its companions follow their own path. `files.maxReleaseBytes` counts
  only the files without it (each sha256 once, companions always); a pointer-backed file is held to its kind's limit.
  A pointer-backed file is not uploaded by the preview or publish that lists it: the engine found it in the store.
  Delivery, rollback and pull treat both alike. Entries without pointer-backed files are unchanged.
- **Files of the media catalog (amendment 2026-12-28).** A page that links an item of the site's media catalog
  ([media-catalog.md](media-catalog.md) §6) has a row in `metadata.files` for each version it is bound to, under
  `asset:~<item id>@<n>`, and its key in `media`; `kind` may then also be `file`. A row that matches a version of the
  entry's `metadata.assets` is such a file: it is not uploaded, counts against neither `files.maxReleaseBytes` nor its
  kind's limit, and must be one that what delivers the site can send (media-catalog.md §7.2; the same
  `PUBLISH_DATA_LIMIT`, checked at the same moments). Entries without such links are unchanged.
- `metadata.fields` holds the page fields of a page (open front matter keys, content-components.md §2.2): name → text or list of texts. Only on entries of pages that have some, so others keep their digests.
- `source_digest` is the digest of the pinned Markdown snapshot the body was generated from. It supports conflict detection and audit; it does not appear in HTTP output.
- No timestamps or operation data are stored here, so identical content yields an identical record.
- **Closed blocks (2027-01-01, [reader-access.md](reader-access.md)).** The entry of a page with closed blocks has
  `full: {right, body}` beside `body`: the version for the holders of `right`. `body` stays the public one. `full` is part
  of the entry digest, and its blob is listed, copied and kept like the one of `body`. Other entries do not have it and
  keep their digests.
- **Site blocks amendment.** An entry of a page that uses site blocks (`authoring: blocks-v2`) adds two metadata keys: `blocks`, mapping each site block the page uses to the signature of the definition it was compiled with (sha256 of the definition without its editor labels, `src/content/pack.ts`), and `compiled_with`, the code release those definitions came from. Pages without site blocks carry neither key, so their entries and digests are unchanged. Both keys are part of the entry digest: recompiling a site-block page against another code release changes its entry even when the text is the same (provenance is part of the entry).
- **Page templates amendment (2026-11-06).** An entry of a page that names a template adds `template` and, with or without site blocks, `compiled_with`: the code release the page was compiled against. A preview compiled against prepared code therefore has a different entry from the one publication compiles against live code, and `publish --expect` refuses it (`PUBLISH_PREVIEW_CHANGED`). To publish such a page, promote that code, prepare the preview again and review it. Pages with neither a template nor site blocks carry none of these keys and keep their digests; their entry cannot tell which code they were prepared for, so `--expect` refuses them through the preview site release instead (§3.4.1, review binding).

### 3.2 Code release

`code-releases/cd_example_01.json`:

~~~json
{
  "schema": "code-release/1",
  "site_settings": {
    "version": 1,
    "min_reader": 1,
    "config": {
      "authoring": null,
      "pageImage": null,
      "delivery": { "assetPrefix": null, "csp": "off" },
      "externalLinks": [],
      "blocks": null,
      "headFields": [],
      "head": null,
      "chrome": null
    }
  },
  "html_contract": 1,
  "shell": "shell.json",
  "component_assets": "components/components.json",
  "files": {
    "components/components.json": "sha256:EXAMPLE_FILE_DESCRIPTOR_1",
    "shell.json": "sha256:EXAMPLE_FILE_SHELL_1",
    "scripts/components.js": "sha256:EXAMPLE_FILE_LOADER_1",
    "styles/styles.css": "sha256:EXAMPLE_FILE_GLOBALCSS_1",
    "components/hero/hero.css": "sha256:EXAMPLE_FILE_HEROCSS_1",
    "components/accordion/accordion.js": "sha256:EXAMPLE_FILE_ACCJS_1",
    "components/accordion/accordion.css": "sha256:EXAMPLE_FILE_ACCCSS_1"
  }
}
~~~

Preparation checks `site.yaml` strictly and writes the normalized `SiteConfig` into `site_settings.config`,
including defaults even when there is no file. The record stays private. The public shell keeps its existing
projections. A captured `site.yaml` stays private too, and full verification still checks its file digest.

Readers check the complete canonical code record against its ID before interpreting settings. They validate
known fields and ignore unknown optional fields. They refuse malformed settings, unknown format versions
and unsupported reader levels. Only an absent `site_settings` selects the legacy reader, which checks and
parses a listed `site.yaml` or uses defaults if none is listed.

Code with a collection that reads private documents ([structured-content.md](structured-content.md) §5.7) has one more
member, `"collection_documents": true`. A publisher without the site setting `collections` refuses such a release
without reading its collection files. Other code has no such member, so its record and ID are unchanged.

Code with a lookup (§3.10) has the member `"lookups": true`, so that an operation on a site without one reads no
collection file to learn that there is none.

Level 1 readers must keep accepting every stored value they already accept, including on rollback.
Source checks may get stricter. If a shared check would reject an existing record, keep the old rule
for stored values and apply the stricter check only to source. The fixed level 1 record in
`test/publish/settings-record.test.js` exercises shared checks independently of the source parser.

Level 2 (2027-01-01) is for code with `readers` ([reader-access.md](reader-access.md) §1); all other code stays at level 1.

If an existing level 1 reader rejects a new value, the writer must raise `min_reader` for releases
that use it. This includes new choices, higher limits and wider patterns in known fields. A setting
that older readers can safely ignore can use a new optional key instead.

The asset directory is `code/cd_example_01/` and contains exactly the files listed, copied byte for byte with relative imports intact. No bundling.

Page-shell configuration, `code/cd_example_01/shell.json` (proposal; owned by this contract):

~~~json
{
  "schema": "page-shell/1",
  "html_contract": 1,
  "lang": "en",
  "stylesheets": ["styles/styles.css"],
  "module_scripts": ["scripts/components.js"],
  "metadata_fields": ["title", "description"]
}
~~~

*Amendment 2026-11-25 (page fields in `<head>`):* when the release's `site.yaml` lists `head.fields`, the generated
shell also has `"page_fields": ["topic_title", "number"]` (that list, in its order). Without it the key is absent,
so every other `shell.json`, and with it every other code release ID, keeps its bytes.

*Amendment 2026-12-03 (site chrome):* when the release's `site.yaml` has `chrome`, the generated shell also has
`"chrome": {"header": "/nav", "footer": "/footer"}` (the slots it names). Without it the key is absent, so every
other `shell.json` and code release ID keeps its bytes. Composition: section 7 and content-components.md §4.

*Amendment 2027-01-01 (languages):* when the release's `site.yaml` has `languages`, the generated shell also has
`"languages"`: the settings as they were read, `{"at": "start" | "end", "folders": [{"folder", "audience"}],
"default"}` (`@foliwake/release-formats/language-settings`). Without the lines the key is absent, so every other
`shell.json` keeps its bytes. A preview uses the shell (§3.9). Live and the publisher use the release settings.

*Amendment 2026-12-05 (site head settings):* when the release's `site.yaml` has any of `head.icon`,
`head.appleTouchIcon`, `head.themeColor`, `head.siteName` and `head.image`, the generated shell also has
`"head": {…}` with exactly those keys and values as written (`themeColor` a string or `{light, dark}`). Without them
the key is absent, so every other `shell.json` and code release ID keeps its bytes. Each named file must be a file
of the release (preparing it fails otherwise). Composition: section 7.

Component asset descriptor, `code/cd_example_01/components/components.json`. **Its shape is owned by [content-components.md](content-components.md) §8.1**; it is copied verbatim, as currently drafted there:

~~~json
{
  "htmlContract": 1,
  "components": {
    "hero": { "css": true, "js": false },
    "accordion": { "css": true, "js": true }
  }
}
~~~

Code release validation (at release time, before upload):

- every descriptor entry with `css`/`js` true has the matching `components/<name>/<name>.css`/`.js` file in `files`;
- every shell path exists in `files`;
- `html_contract`, `shell.json` `html_contract` and the descriptor's `htmlContract` are equal;
- every JS `import` specifier and CSS `url()` is relative and resolves inside the release directory (no bare specifiers, no absolute `/code/...`, no `latest`, no other origin);
- the release root contains `scripts/components.js`, `styles/styles.css` and `components/components.json`.

**Fonts and images amendment (2026-11-02).** Besides `.js`, `.css` and `.json`, a code release captures every tracked font and image file under `components/`, `scripts/` and `styles/` (referenced or not; lower-case extensions; dotfiles and dot-folders excluded, as for every code file): `.woff2`, `.woff`, `.ttf`, `.otf`, `.svg`, `.png`, `.jpg`/`.jpeg`, `.webp`, `.avif`, `.gif` (the list is `src/shared/code-files.ts`). They are uploaded with their `font/*` / `image/*` content types and served from `/code/<cd>/…` like every code file (immutable, `nosniff`); an `.svg` is served with `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox`, so an SVG opened on its own runs no script in the site's origin (as an `<img>` or CSS image it never runs scripts). A CSS `url()` to one of them follows the same rule as every reference: explicitly relative (`./`, `../`), inside the release, present in it (`?…` and `#…` are ignored). Other file types are still not captured. Existing releases are unchanged.

**Site blocks amendment.** A site defines its own blocks as `components/<name>/<name>.json` (with `<name>.css` and optionally `<name>.js`). At release time the engine reads them with the same rules as `page check`; invalid definitions refuse the release. Valid ones are stored as the engine-generated file `blocks.json` at the release root (next to the generated `shell.json`; the pack format `foliwake-blocks/1` with each definition as written). Site files are captured only under `components/`, `scripts/` and `styles/`, so a record that does not list `blocks.json` is a release without site blocks (including every release from before this amendment); a listed file that is missing, does not match its digest or does not decode makes the release invalid, never "without site blocks". A site without a hand-written `components/components.json` gets one generated from its block folders (a definition-only block is declared `{"css": false, "js": false}`), validated with the generated-descriptor policy of `page check`; a hand-written descriptor is kept as it is.

Preview and publication compile site-block pages against the definitions of the live code release at the start of the operation (recorded on the operation as `compilation_code_release`), never against the working directory. A source sync checks site-block pages against the same definitions (those of the live code release when the sync runs; none yet, or unreadable, is `BLOCKS_PACK_MISSING` with the reason; `sync --code` checks against a migration's target instead, §6.12), so a snapshot that preview could not compile is not selected. Content that needs a definition live code does not have fails as ordinary content errors: promote the code first, then publish the content. A code release whose definitions differ from those live pages were compiled with (changed or removed) still goes live; the operation returns a warning per block naming the affected pages (`BLOCKS_DEFINITION_CHANGED` / `BLOCKS_DEFINITION_REMOVED`), and so does a content publication rebased onto newer code. Signatures cover definitions, not JavaScript: making new code work with HTML compiled from older definitions is the site developer's responsibility, checked in preview. Missing component declarations still refuse as before (section 7).

**Page templates amendment (2026-11-06, content-components.md §13).** `templates/` is a code root. The engine reads template folders with the same rules as `page check`; invalid definitions refuse the release. A release with templates gets a generated `templates.json` at its root, listed and digest-checked like any file, schema `foliwake-templates/1`: `{"schema": …, "templates": {"<name>": {"label", "paths"?, "blocks"?, "css": bool, "js": bool}}}` (`paths` optional since 2026-11-15; an engine from before refuses a registry without it as damaged, and an origin from before fails its preview template check on such a record, so deploy both before site code drops `paths`). It is a separate file, not a part of `components/components.json`, because a hand-written descriptor stays the site's and because a release without templates must keep its ID and a page without a template must cost no read. A record that does not list the file is a release without templates; a listed file that is damaged, or that disagrees with the release's files or block definitions, is `CODE_RELEASE_INVALID`.

**Authoring tools root (2026-11-22).** Code releases also capture `editor/` as generic data for authoring tools
(palettes and editor metadata), alongside `components/`, `scripts/`, `styles/`, `templates/` and `references/`.
The engine does not interpret its contents and pages never load it automatically; files use the existing code extension
allowlist and public access rules at `/code/<cd>/editor/…` (locally `/editor/…`).

**Inline references amendment (2026-11-16, content-components.md §3.7).** `references/` is a code root: `references/<kind>.json` (a table, format `foliwake-references/1`) and the images it names (any code asset extension), captured as written; no file is generated. The engine reads the tables with the same rules as `page check`; an invalid table or a missing image refuses the release (`REFERENCES_TABLE_INVALID`, `REFERENCES_IMAGE_MISSING`). Preview and publication resolve references against the tables of `compilation_code_release`, like block definitions; a table that does not read back from a stored release is `CODE_RELEASE_INVALID`. Pages never point at `/code/<cd>/references/…`: a reference image is page media at `/media/<sha256>.<ext>`, where the sha256 is the file's digest in the code release record Publication and preview store each such image create-only at `media/<sha256>.<ext>` (shared by both channels since the no-copy amendment of §2; `<prefix>media/…` before it) with the release file's own bytes (read from `code/<cd>/references/…` and checked against the record's digest), list the key in the entry's `media`, and reuse an existing object like any media upload (§2 no-copy amendment: `head` first, or read back with `FOLIWAKE_VERIFY_EXISTING=1`; never written twice). An entry of a page that used a table records `metadata.references: {"<kind>": "<table signature>"}` and `compiled_with`; other entries are unchanged. A code release (promotion or code rollback) whose tables differ from those live pages were compiled with goes live with a warning per kind naming the pages (`REFERENCES_TABLE_CHANGED` / `REFERENCES_TABLE_REMOVED`, returned with the block warnings, the kind in `block`), and so does a content publication rebased onto newer code.

The three page rules (`TEMPLATE_UNKNOWN`, `TEMPLATE_PATH`, `TEMPLATE_BLOCK`) also run over a whole page set, from release entry paths, `metadata.template` and the names in `metadata.blocks`:

- Content publication: the entire resulting set, retained entries included, against the final code, on the first attempt and after every rebase.
- Code promotion and code rollback: live content against the target code, on every attempt. `assertCompatible` first refuses code that does not declare a template in use (`INCOMPATIBLE_HTML_CONTRACT`, with `TEMPLATE_UNKNOWN` diagnostics).
- A refusal carries the code of the first problem and all of them as diagnostics; live is unchanged. Narrowing a template's `paths` or its `blocks` can invalidate pages that name it; adding a template or widening its `paths` never invalidates a page that names none.
- Unpublish and full rollback are not checked: they cannot add a violation, and must stay available when one exists.

Preview compiles against live code unless the operation names prepared code (`preview --code <cd>`, `compilationCode`). That changes what pages are compiled against and recorded as `compilation_code_release`; the preview site release still pairs with live code. So a page using what only that code has answers 409 on the plain preview host and works on a branch that selects the code. The plain preview host validates the page it serves, and a branch host validates the whole preview content, as for components.

**Engine files amendment (block-kit, 2026-11-10).** `_foliwake/` at the release root is the engine's: a captured input there is dropped (like `shell.json`), never taken from the site. When a `.js` file of the release contains the path `_foliwake/block-kit-1.js`, the engine adds `_foliwake/block-kit-1.js` with the bytes of its own `site-kit/block-kit-1.js`, listed and digest-checked like every file and served from `/code/<cd>/_foliwake/block-kit-1.js` with the immutable code headers. Blocks import it relatively (`../../_foliwake/block-kit-1.js` from `components/<name>/<name>.js`), so the reference check of this section applies unchanged, and a page embedded elsewhere (for example a React app proxying `/code/<cd>/…`) loads the kit of the same release (a proxy of `/code/<cd>/…` must allow `_foliwake/` besides the code roots). A release whose code does not name the kit is byte-identical to before, and so keeps its ID. The kit of a release never changes; a newer engine's kit enters with the next release. `foliwake dev` serves the engine's current file at `/_foliwake/block-kit-1.js` (local code root `/`), and the JSON Schema of block definitions at `/_foliwake/block-1.schema.json`.

**Engine files amendment 2 (block-kit as `foliwake`, 2026-11-12).** Adds to the amendment above, which stays in force for `_foliwake/block-kit-1.js` (unchanged; a release whose scripts name it still gets it, so sites on the old kit keep preparing releases until they migrate). Every code release gets `_foliwake/block-kit.js` and `_foliwake/lit-html.js` (lit-html 3.3.3, unchanged; BSD-3-Clause) with the bytes of the engine's `site-kit/`, whether or not its code names them, so release IDs of all new releases change once. Blocks import the kit by the bare specifier `foliwake`: the reference check accepts exactly that bare specifier in scripts (a release without the kit is refused), and every composed page (`composeReleasePage`, compose/4; the local shell) starts its `<head>` with `<script type="importmap">{"imports":{"foliwake":"<codeBase>_foliwake/block-kit.js"}}</script>`, before any module script. A page with a Content-Security-Policy allows the map by the SHA-256 of its text (the history view sends `script-src 'self' 'sha256-…'` per page). The origin's response cache format is v6 (the composed HTML changed). An app that embeds bodies puts the map in its document, scoped to the release's code path (`{"scopes": {"<proxy>/<cd>/": {"foliwake": "<proxy>/<cd>/_foliwake/block-kit.js"}}}`): `@foliwake/next` renders it with the page, `@foliwake/client` adds it when it is missing. Limits: a map added after the document's first module load (a client navigation to another release, two releases on one page) needs browsers with multiple import maps (Chrome 133+); a module preloaded (`modulepreload`) before the map is in the document fails to resolve `foliwake`, so `@foliwake/next` hints modules as `preload as="script"`. `foliwake dev` serves both files under `/_foliwake/`.

**Structured content amendment (2026-12-20, [structured-content.md](structured-content.md)).** `models/` and `collections/` are code roots: `models/<name>.json` and `collections/<name>.json`, one level deep, nothing else under them. They are checked together when the code release is prepared; files that do not fit refuse the release (`COLLECTION_CONFIG_INVALID`, `COLLECTION_NOT_PUBLIC`). They are listed in `files` like every code file but are **never served**: the origin answers 404 for `/code/<cd>/models/…` and `/code/<cd>/collections/…`. A release without them is unchanged. Collection versions a sync derives are written to the private store prefix `collections/v1/` (structured-content.md §5.5), which no route serves. A page that references entities records `metadata.entities: {"versions": {"<collection>": "cv_…"}, "uses": "sha256:…"}` and `compiled_with`; its uses record and the preview evidence are private objects under `bindings/v1/` (structured-content.md §6), which no route serves either. A publication of a reviewed preview builds such a page from the versions its reviewed entry names and compares its bindings digest too where it compares only the source (new code waiting); rebases, retries and the recovery of an unknown commit reuse the prepared bindings; a full rollback restores entries with their bindings (structured-content.md §6.7). A page that shows items of the media catalog records `metadata.assets` in the same way (media-catalog.md §7); a private original it was built from is named there only, never in `media`. Code that changes the rules of a collection live pages are bound to keeps their entries on promotion and code rollback and warns (`COLLECTION_CONFIG_CHANGED`, among the operation's `block_warnings`); a migration preview rebuilds each page from its own bound versions when the new rules can read them, else reads its table again and lists it (`COLLECTION_NEEDS_SYNC`) (structured-content.md §6.8).

**Query index amendment (2026-11-04, §3.7).** Exactly one root file is captured besides the code roots: `query.yaml` (an exact-name exception in the dirty check and the committed-file listing, not general YAML capture). It is validated when the code release is prepared (schema `foliwake-query/1`); an invalid file refuses the release. It is stored as `code/<cd>/query.yaml` and listed in `files` like every code file. A release without it has no indexes; releases from before this amendment are unchanged.

**`robots.txt` amendment (2027-01-01, §3.8).** `robots.txt` is the fourth root file that is captured by its exact name,
after `query.yaml`, `access.yaml` and `site.yaml`. It must be text in UTF-8 of at most 512,000 bytes (500 KiB, what the
large search engines read); another file refuses the release. It is stored as `code/<cd>/robots.txt` and listed in
`files` like every code file. A release without it is unchanged, and so is the ID of its code. An engine from before
this amendment does not capture the file, and serves a release that lists it without the route of §3.8.

A code release supports exactly one HTML contract version. This engine prepares code for the current version only, 2; stored contract 1 code stays valid and servable.

The operation and site release hold provenance (Git revision, author). Preparing the same inputs with the same
engine produces the same code release ID. Adding `site_settings` to the canonical record changes that ID once
on the next preparation, even without `site.yaml`. Existing releases keep their IDs and page ETags.

### 3.3 Site release

A site release may also pin a private [redirect table](redirects.md). Older records have no redirects.
The table is checked on page misses. It is independent of the page record and query indexes.
Store all private redirect parts before their root and the root before the site release. Retain the
root and its parts together for every release that names it, including rollback targets.

`site-releases/sr_example_02.json`:

~~~json
{
  "schema": "site-release/1",
  "site": "example",
  "content_release": "cr_example_02",
  "code_release": "cd_example_01",
  "html_contract": 1,
  "parent": "sr_example_01",
  "operation": {
    "id": "op_example_02",
    "kind": "content_publish",
    "pages": ["questions"]
  },
  "created_at": "2026-01-01T00:00:00Z"
}
~~~

- `kind` is one of `content_publish`, `unpublish`, `collection_withdraw` (§3.10), `code_release`, `rollback_full`, `rollback_code`. Rollbacks add `"rollback_to": "<sr-id>"`; code releases add `"source_revision": "git:EXAMPLE_REVISION_02"`.
- `parent` MUST be the site release that was live when this record was prepared. The CAS (section 4) guarantees that a site release becomes live only while its parent is live, so following `parent` from the live site release yields exactly the committed history. Prepared-but-never-committed site releases are orphans and are never reached by that walk.
- A site release MUST NOT be created unless `content_release.html_contract` equals `code_release.html_contract`; `html_contract` repeats the checked value.
- Query index amendment (§3.7): optional `indexes` (target → `{digest, rows, columns}`), and in older releases `sitemap` (`{digest, origin, urls}`, retired). Absent: no index (every release before the amendment).
- Sitemap of `site.yaml` (§3.7, 2026-12-31): optional `sitemap_files` (`{origin, target, parts, urls, manifest?,
  none?}`). Absent: its code asks for none, or an engine made it that knows no such sitemap.
- Review binding amendment (§3.4.1): a preview site release may carry `prepared_for_code`. Absent means no other code was named, or the release predates the field.

### 3.4 Live and preview references

`refs/live.json`:

~~~json
{
  "schema": "site-ref/1",
  "site": "example",
  "channel": "live",
  "generation": 2,
  "site_release": "sr_example_02",
  "operation": "op_example_02",
  "committed_at": "2026-01-01T00:00:00Z"
}
~~~

- `generation` increases by exactly one on every successful CAS. `operation` identifies the operation that wrote it.
- `fenced_by` is optional. It names an operation that rewrote the ref to stop its own timed-out CAS from landing (§6.6); the other fields stay as they were. Readers ignore it, and the next commit drops it.
- `fences` is optional: how many fences this ref has had, from the second one on. A store whose tokens come from the
  content would give an earlier token back for the same bytes, and a write sent under it could land. Readers ignore it,
  older ones too, and the next commit drops it.
- The store returns an ETag for this object, for example `<opaque-token-7>`. That token is an opaque CAS token: the publisher copies it into `If-Match` and never parses it, compares it across stores, or treats it as a content hash. Application digests are always the `sha256:` values defined in section 5.
- `refs/preview.json` has the same shape with `"channel": "preview"`, its own generation sequence, and site releases whose content release lives under `preview/`. A preview operation never writes `refs/live.json` and vice versa.
  One exception (2026-12-15): a preview that brings its code (`channels.preview` with `code`) to a site without any
  live release first makes release 1 from that code, the code and no pages, as the first `code prepare` does. That is
  a live write of its own, with its own operation record; it needs the right to prepare code, and no page is published.

### 3.4.1 Amendment: branch preview

Preview does not always take its code from live. Existing content preview and live release records remain valid; a separate branch selection supplies preview code. A historical `code_release` field on the content-preview site record is not the active branch-code selector after migration.

**Two independent selections:** `refs/preview.json` supplies shared draft content; a branch selection supplies an immutable code release. Main and feature previews read that same content channel. Public live continues to read one committed content/code pair from `refs/live.json`; it never follows a moving branch selection.

1. Preparing a code artifact writes immutable files/records and records the pinned Git SHA. It does not change either content channel, any branch selection or live. An explicit branch operation selects the prepared code ID; an explicit live promotion is a separate operation (§6.2).
2. Each branch has an independent conditional reference and immutable selection history, recording the exact branch name, code ID, source SHA, generation, operation and parent. Use create-only initialization and ETag-based CAS updates. Persist intent before CAS and recover ambiguous outcomes from committed history. Different branches cannot overwrite each other. A losing same-branch update must conflict if another target won; do not silently overwrite it on retry. Failed/uncommitted branch records confer no delivery eligibility.
3. Branch selections are separate from `refs/preview.json`. Updating preview content preserves all branch selections; updating branch code preserves preview content and live. Keep the live-plus-selected-drafts content policy (amended for explicit selected-page updates by §3.4.2). Bootstrap the configured default branch (`main` initially) from current live code once, explicitly; afterward preview content updates must not reset branch code. Unknown explicit branches fail clearly rather than falling back to main.
4. On a protected preview request, resolve one preview content snapshot and one selected branch-code snapshot. Validate HTML/component/shell compatibility before composing the response. Emit only immutable URLs pinned to that code ID. Concurrent independent pointer advances do not imply a frozen reviewed pair; incompatible combinations return protected `no-store` diagnostics without silent content regeneration or code substitution.
5. Preview code delivery requires evidence from a committed branch-selection history (or committed live history for existing releases), plus a declared file in the code manifest. Retain older committed branch code for already-open previews. Resolve this evidence from storage, including after a cold restart; uploads, object listings and SQLite alone are insufficient. Missing authority fails closed; unavailable authority is a non-cacheable service error. This preview authority never grants public access: §2.1 still requires committed **live** history. Protect preview HTML, code, media and errors with the existing preview listener, auth/TLS, `no-store` and `noindex` rules. Branch query/host/path values cannot bypass the public listener's eligibility checks.
6. Live promotion pins an explicit prepared code ID and its provenance before starting; it never follows a mutable branch on retries or captures the current working tree again. Recheck compatibility against current live content and apply the existing content/code CAS, recovery and rollback rules. Promotion changes only live code, not preview content, branch selections or live content. Editing, checkout, push and merge alone have no publication effect.

Branch identifiers must round-trip without collisions (including `feature/x` versus `feature-x`) and must not be interpreted as filesystem paths. This amendment adds no public per-branch live endpoint, GitHub synchronization, content branches or new DNS requirement.

**Author review view.** The **plain** preview host (`127.0.0.1`/`localhost`, multi-site `<previewBaseHost>`) is the author review view: it always serves the preview content pinned with the code recorded in its preview site release (the live code when the preview was saved) — never branch-selected code, also after the default branch is bootstrapped. Its pages carry `X-Preview-Release` (the preview site release) and `X-Code-Release`. The dashboard's "Open preview" links and the URLs `foliwake preview`/`site status` print target it, and `publish --expect <preview site release>` binds exactly this content/code pair (live code changed since → `PUBLISH_CODE_CHANGED`). Branch code, the default branch included, is served only on labelled branch hosts (`<label>.localhost`, `<label>.<previewBaseHost>`); `foliwake branch list/bootstrap` print those. The default host does not use the default branch selection after bootstrap.

*Author preview address.* A configured `previewUrl` is the public address of this author view, so it must never resolve to a branch rendering. The configuration loader and the dashboard save refuse (and link building refuses again) a `previewUrl` whose host the preview origin would route to a branch or to another site — the origin's own routing rule (`src/origin/hosts.ts`, shared with the request routing): `<one label>.<previewBaseHost>` of any site of the project, another site's `previewBaseHost`, and `<label>.localhost` (the single-site branch form) unless it is a configured preview base host. Any other host — a public alias or CDN — is accepted: it **must forward to the plain preview host** (`previewBaseHost`), and Foliwake cannot verify what an external alias forwards to. Branch previews for developers stay on the labelled hosts.

*Frontend branch previews.* A branch may additionally own one **readable host name** — the slug of its name (`feature/hero` → `feature-hero.<previewBaseHost>`) — through an explicit, CAS-guarded store record `branch-hosts/<name>.json`; the first branch to claim a slug owns it, a colliding branch keeps only its canonical label host (labels remain the collision-free identifier). Readable names never contain `--`, so they cannot be mistaken for labels. **Branch deletion** retires the branch reference (a CAS write that keeps generation and selection and adds `retired`) and releases its readable name; every host of the branch then answers the protected `404`. Selection records, code and media are not deleted (immutable; normal retention). Both are preview-only: live eligibility (§2.1) and the author-preview-address rule above are unchanged — every `<one label>.<previewBaseHost>` host, readable or not, stays refused as a `previewUrl`.

**Review binding amendment (owner-approved fix, 2026-11-06).** `publish --expect` publishes the content and code pair the reviewer looked at; when that is not the pair publication would make live, it refuses, naming both code releases, and writes nothing to `refs/live.json`.

| Reviewed on | The response names | Pass to `--expect` | Publishes when |
|---|---|---|---|
| Plain preview host (normal flow, unchanged) | `X-Preview-Release: sr_…`, `X-Code-Release: cd_…` | `sr_…` | the release's `code_release` is the code going live, and it has no `prepared_for_code` |
| Branch host | `X-Publish-Expect: sr_…@cd_…`, `X-Code-Release: cd_…`; its pages have no `X-Preview-Release` | `sr_…@cd_…` | as above, and that `cd_…` is also the code going live |

- `prepared_for_code` is recorded on a preview site release when `preview --code <cd>` names code other than the release's `code_release`, also after a preview rebase. The release was prepared to be seen on that code, so `--expect` refuses it (`PUBLISH_PREVIEW_CHANGED`) under any code. It describes that release only: a later preview without `--code` has no such field and binds the plain pair again. Entries do not change, so a page with no template and no site blocks keeps its bytes, digests and ETags.
- A branch host target whose code is not the code going live is refused (`PUBLISH_PREVIEW_CHANGED`); so is a release whose `code_release` is not (`PUBLISH_CODE_CHANGED`). Promoting the branch's code therefore does not replace a review: prepare the preview again and review that.
- While new code waits in the preview (`preview_update: migration`, and its code is not live), every branch host target `sr_…@cd_…` is refused (`PUBLISH_PREVIEW_CHANGED`), whatever its code, also live code. The stored bodies of that preview were compiled by the waiting code, a branch host shows them in the shell of its own code, and publication compiles the source under live code: no branch host shows that result. The message says to review in the preview, or to release or replace the waiting code first. A bare `sr_…` keeps its rule: the page is built on live code, and its path, its `source_digest` and its bindings digest must be the reviewed ones ([structured-content.md](structured-content.md) §6.7).
- These checks run before anything is prepared and again before every live CAS, including rebases and retries. They read only `expect`, kept in the operation's intent, and immutable site release records.
- A release without `prepared_for_code` is read as the plain host's pair, as it always was. No merged release wrote `--code` previews, so previews already in storage keep publishing. The one exception is a `--code` preview made by a build of the unmerged `page-templates` branch: a page with no template and no site blocks in it still publishes under the recorded code; prepare it again.
- A branch host's `.plain.html` and Markdown responses name neither `X-Preview-Release` nor `X-Publish-Expect`; review the page itself for its target. Branch hosts serve no index or sitemap. The plain preview host's responses are unchanged.
- The limit: a bare `sr_…` is an assertion of the plain host's pair, not proof of what someone viewed. The publisher cannot know which host a person looked at. Someone who views only a branch host and then types the `sr_…` that `preview` or `site status` printed has asserted the plain pair, and it publishes under that pair. The guarantee is only that no branch host response header hands out an identity that means the plain pair. The text of a branch host's Markdown `not-in-release` 404 still names the preview release.


### 3.4.2 Preview-preserve amendment: selected-page updates

It amends the "live entries + selected drafts" content policy for **explicit selected-page preview updates** only; full previews and live publication are unchanged.

- A preview operation with explicit pages and an existing `refs/preview.json` composes the current preview with those pages replaced: an entry of another page is kept unchanged (body digest, media keys as it lists them: shared `media/…`, or `preview/media/…` in a preview older than the no-copy amendment of §2) when it is an unpublished preview page or an unpublished edit; an entry that is a copy of live (equal to the live entry the base preview was prepared from, `live_site_release`, or to current live) is taken from current live again, so content removed from live is never resurrected. A kept entry whose live page changed or was unpublished since the base preview, or whose path is now owned by another page, is refused (`PUBLISH_PREVIEW_RECONCILE`); an entry whose page is missing from the operation's pinned sources is not kept only when the preview the caller read before pinning its content root (`pinnedBase`, a committed ancestor of the base) held exactly that entry — without that evidence nothing is dropped for being missing; an entry introduced or changed by a newer preview (a concurrent update it rebases onto) is kept as it is. Kept objects are verified against their content addresses before the CAS (`PUBLISH_PREVIEW_OBJECT_MISSING`) unless the base preview was committed by an operation of the same state database: that operation wrote, copied or verified every object it names before its own CAS, by this same rule, and nothing removes preview objects a release names (fast preview, amendment 2026-11-20); a base this database did not commit (another server, a restored database) is verified object by object. The same holds for the copies of live and the inherited preview Markdown of such an update: a content-addressed `preview/` object that a trusted base's content release names is neither read nor copied again (second amendment 2026-11-20); any other is copied from live or verified as before. Kept entries must be declared by the code the new preview names when that code changed.
- With no preview yet, or without explicit pages (a full preview), the content is current live entries + the prepared pages, as before.
- The preview site release records `"preview_update": "selected"` and, when there was a base, `"retained_from": "<base preview site release>"` (equal to `parent`); `operation.pages` lists only the pages the operation prepared. Readers that do not know these optional fields ignore them.
- A lost preview CAS of a selected update composes again on the new preview from the same pinned entries; a prepared page that another update changed meanwhile ends the operation in `conflict`. A full preview that lost its CAS to a selected update ends in `conflict` instead of overwriting it. Intents recorded before this amendment are not rebased (`conflict`).
- Publication is unchanged: a kept page goes live only when it is selected for publication and re-preparing it from the selected snapshot renders exactly the reviewed preview entry (`--expect`); purge paths are those of the published pages only.

### 3.4.3 Preview Markdown URLs amendment

Additive and preview-only.

- A **preview** content entry may carry `markdown: "sha256:<hex>"`, the digest of the exact pinned Markdown bytes the entry was rendered from (Git/local Markdown, or the connector Markdown of Drupal / Google Docs). The object is stored create-only at `preview/markdown/sha256/<hex>` (`text/markdown; charset=utf-8`, at most 2 MiB; above that the field is absent). The field is covered by the content release ID, not by the entry digest (§5): ETags, live no-op checks, `--expect` comparisons and preview-preserve classification are unchanged.
- **Live entries never carry `markdown`**, and no unprefixed `markdown/` key is ever written. Live content release IDs and uploads are unchanged. Neither listener has a generic object route.
- Kept preview entries (§3.4.2) keep `markdown`, and their object is verified with the body and media. A copy of live inherits the base preview entry's `markdown` only when the path, entry digest **and `source_digest`** are equal, and the object verifies.
- The preview listener answers `GET`/`HEAD <page path>.md` (`/index.md` names `/`) from the content release `refs/preview.json` selects, on the plain and branch hosts, behind the same auth. It returns `no-store, private`, `nosniff`, `Content-Security-Policy: default-src 'none'; sandbox` and `ETag: "md-<hex>"`. Responses: 404 `X-Markdown-Unavailable: not-in-release` (no artifact), 404 `closed-blocks` (a page with closed blocks on a preview without a password, [reader-access.md](reader-access.md) §5), 409 `ambiguous`, 503 for a missing or corrupt object. The live listener and the integration review route have no Markdown view (the review route answers 404 `X-Markdown-Unavailable: review-route`).

### 3.4.4 Plain HTML URLs amendment

Moved to [plain-html-urls.md](plain-html-urls.md) §1 (2026-11-10), with the plain/2 code release. Its headers and validator are in §8.1 below, its release checks in §7.

### 3.5 Operation intent (SQLite, workflow state only)

~~~json
{
  "operation_id": "op_example_02",
  "kind": "content_publish",
  "site": "example",
  "channel": "live",
  "requested_by": "owner",
  "selected": [
    {
      "page_id": "questions",
      "base_entry": "sha256:EXAMPLE_ENTRY_Q_1",
      "snapshot_entry": "sha256:EXAMPLE_ENTRY_Q_2"
    }
  ],
  "base": { "generation": 1, "site_release": "sr_example_01", "ref_token": "<opaque-token-6>" },
  "target": {
    "generation": 2,
    "content_release": "cr_example_02",
    "code_release": "cd_example_01",
    "site_release": "sr_example_02"
  },
  "state": "commit_pending",
  "rebase_count": 0,
  "invalidation": { "urls": ["/questions"], "all_html": false, "state": "not_started", "attempts": 0 },
  "history": [
    { "state": "requested", "at": "2026-01-01T00:00:00Z" },
    { "state": "prepared", "at": "2026-01-01T00:00:00Z" },
    { "state": "commit_pending", "at": "2026-01-01T00:00:00Z" }
  ]
}
~~~

Query index amendment (§3.7): `invalidation.urls` also lists the changed index targets (logical paths, saved with the target before `commit_pending`); `invalidation.all_mutable: true` marks the §11 recovery scope (absent = false).

`live_origin` (2026-12-31): the origin of the site's live address (`liveUrl`, http or https), read once when the
operation was created, by the rule of the canonical link. Absent: no address is configured, or the intent is older.
The sitemap of `site.yaml` is built with it (§3.7), also after a restart or a rebase. `sitemap_manifest`: the files
the prepared release names (null: none), checked before the commit. `sitemap_report`: what the
result says of the sitemap, also why a rollback goes without.

`base_entry` is the live entry digest for that page when the request was accepted (`"absent"` for a new page). `snapshot_entry` is the entry generated from the pinned source snapshot. For `code_release` the intent instead carries `target.code_release` and `base.code_release`; for rollbacks, `rollback_to`.

State transitions:

~~~text
requested ──► prepared ──► commit_pending ──CAS 200──► committed ──► invalidation_pending ──ack──► done
                 ▲               │
                 │            CAS 412 ──► rebasing ──┬─► prepared        (allowed rebase, section 6.3)
                 │               │                   ├─► conflict        (terminal, live unchanged)
                 │               │                   └─► superseded      (terminal, live unchanged)
                 │       timeout/5xx/reset ──► commit_unknown ──resolve──► committed | rebasing
                 │
 requested/prepared ──fatal error──► failed                              (terminal, live unchanged)
~~~

- `commit_pending` MUST be durably written, including `target` and `base.ref_token`, **before** the CAS request is sent.
- `committed` is entered only on CAS success or when recovery (section 6.6) proves the commit. From `committed` on, the operation can never return to an uncommitted state.
- `invalidation_pending` is set in the same SQLite transaction as `committed`. `done` requires the invalidation acknowledgement described in section 8.4.
- `rebasing` creates a **new** site release ID (new parent) and a new `target`; the earlier prepared site release becomes an orphan.

### 3.6 Amendment: sites

Everything above applies per site.

- **One bucket per site.** Each configured site has its own bucket (distinct normalized endpoint + bucket) and its own state directory and SQLite database. Keys inside a bucket are unchanged: `refs/live.json`, `refs/preview.json`, `branches/…`, releases, code and media. A shared bucket with per-site prefixes is not supported.
- **Bindings.** `site.json` in the bucket — `{ schema: 'site-binding/1', site, storage_target, created_at, adopted }` — and `<stateDir>/site-binding.json` — `{ schema: 'site-state-binding/1', site, storage_target, created_at, adopted }` — are written create-only by `init` (empty bucket) or `site adopt` (an existing bucket; publishes nothing, keeps refs, history, pending jobs and provenance). Mutations require both to name the selected site and storage target; conflicts are refused before any write (`SITE_BINDING_CONFLICT`, `SITE_NOT_ADOPTED`, `SITE_STATE_CONFLICT`).
- **Storage move amendment (2026-12-06).** A storage move is the one writer that rewrites the state binding
  (`src/sites/binding-rebind.ts`; the old record is archived under `<stateDir>/archive/move-<id>/`). Its switch
  makes two ordered writes under the site's deploy lock and state lease: first the **fence** (the state binding
  names the new storage target, so every process that still holds the old settings fails its binding check and
  writes nowhere), then the **commit** (the site entry's `storage`, written at its revision). A crash between
  them leaves live served from the complete old bucket and every write refused until the move is resumed. Every
  writer of a site's storage (publisher, branch manager, named versions) checks the state binding again inside
  its state lease, right before it writes, so a writer opened with the old settings is refused once the fence is
  written. Recovery and a resumed move read where the switch got from the binding and the site entry, not only
  from the move's own checkpoints. After the commit a sweep copies write-once objects a writer outside any lease
  still put into the old bucket; a ref changed there is reported (`STORAGE_MOVE_LATE_WRITE`), not copied. A move
  holds each object whole in memory, so every pass refuses an object over 256 MiB before it copies anything
  (`STORAGE_MOVE_OBJECT_TOO_LARGE`); after the commit the sweep leaves such an object in the old bucket and reports it
  (`STORAGE_MOVE_LATE_LARGE_FILE`): no release names it, since every writer of one held the locks. A site
  keeps at most one old copy: a new move is refused while one is kept (`STORAGE_PREVIOUS_KEPT`).
- **Provenance.** Code operations, code-provenance records and new init/promotion/code-rollback site releases record `source_repository: { mode: 'remote' | 'local', identity }` next to `source_revision`. Code IDs remain content-derived.
- **Routing.** One live and one preview listener serve all sites. The normalized Host selects the site: exact `liveHosts` on live; `previewBaseHost` (default branch) or `<branch-label>.<previewBaseHost>` on preview. Unknown or malformed hosts get `404`/`400` with `no-store`; there is no default-site fallback, and forwarded-host or client site headers are ignored. Each site's preview token protects only that site. Record, body and eligibility caches are per site, and §2.1 eligibility is checked only within the routed site's committed history.
- **Cache.** The shared cache keys entries by site and URL; unknown hosts are never cached. Every purge (selected paths including query variants, all HTML, immediate and final, retries) is scoped to one site through that site's purge token, so purging A never evicts B. `GET /__cache-probe` on a live host reports each site's store health separately.
- A site whose store is unavailable fails with `503 no-store`; other sites keep serving. Delivery needs only configuration and storage, no checkout, content directory or SQLite.

### 3.7 Query index amendment

Additive: no migration of stored records.

- **Configuration.** `query.yaml` in the code release (§3.2): `version: 1`, `indices.<name>` with `include`/`exclude`
  (bounded globs: `/`-separated segments of `[a-z0-9_-]` and `*`, `**` as a whole segment; a page must match an include
  and no exclude; `/x/**` matches `/x`), `target` (a normalised absolute `.json` path, unique, outside the reserved
  prefixes, not `/sitemap.xml`) and `properties` (the built-in `id`, `title`, `description`, `lang`, or the name of a
  page field, whose cell is the field's text, a list as JSON text, `""` when the page has none; not `template` or
  `authoring`; `path` is always the first column; or a computed `image.src` or `image.srcset`, amendment below),
  no `sitemap` (retired, below). Limits: 10 indexes, 20 properties (10 before 2026-12-30), 20 globs per list, 200 characters
  per glob or target, 64 characters per index name, 64 KiB per file.
- **Build.** A pure function of (content release entries, `query.yaml`, the shell's `lang`, the channel, the code's
  `delivery.assetPrefix`, extractor version 1 or 2): rows by path in code-unit order, string cells, `""` for missing
  values, `lang` = the page's, else the shell's. Every operation that creates a site release builds them after the final
  (content, code, parent) is chosen and before the record is uploaded and `prepared` is recorded: publish, unpublish,
  `init`, code promotion and rollback, preview (full, selected, rebase) and every rebase. A **full rollback copies** the
  target's `indexes` as they are (including their absence) after reading and
  digest-checking each object (`PUBLISH_INDEX_INVALID`). Recovery of an ambiguous CAS reuses the prepared release and
  never rebuilds. Limits (50,000 rows per index, 1,000 characters per value, 10 MB per index object, 50 MB per release)
  refuse the operation (`PUBLISH_INDEX_LIMIT`); nothing is truncated.
- **Storage.** `<prefix>indexes/sha256/<hex>` (`application/json`, canonical `{schema: "foliwake-index/1", extractor, columns, rows}`) and `<prefix>sitemaps/sha256/<hex>` (`application/xml`), create-only like bodies.
- **The sitemap of `query.yaml` is retired (2026-12-31).** It was built from an index under the site setting
  `sitemap.origin`. Code whose `query.yaml` has `sitemap` is refused when it is prepared, with what to write in
  `site.yaml`; in code that is live the key means nothing. The site setting is ignored, and `sites.status` says so in
  `notes`. The `sitemap` field of older releases stays in their records, and no address serves it.
- **`sitemap` in `site.yaml` (2026-12-31).** `sitemap: true` (the target is `/sitemap.xml`) or
  `sitemap: { target: /<…>.xml }`. The target follows the rules above, and its longest part name,
  `<target without .xml>-50000.xml`, must be a served path too (at most 200 characters). A target below `code/` or
  `media/` under an asset prefix, such as `/news/_fw/media/map.xml`, is refused: delivery answers there with files.
  `code prepare` warns (`SITEMAP_NOT_SHOWN`) when the site has no live address, or the code closes the sitemap.
- **What may be advertised (2026-12-31; `@foliwake/release-formats/advertised`).** A page of the release
  that is no header or footer, has no `robots: noindex` page field, and that anybody may read: by `access.yaml` when
  the code release lists one; without one, every page, except on a delivery that closes pages without rules. A listed
  `access.yaml` that is missing, has another digest or is invalid closes everything. The addresses of the sitemap need
  no `allow`; a `deny` that matches its target or one of its parts closes the whole sitemap.
- **The files of the sitemap (2026-12-31).** Every operation that makes a live site release
  builds them from the final pair of content and code, a full rollback and a rebase too; nothing is copied from an
  earlier release. Listed are the pages that may be advertised, below the folder of the target (`/news/map.xml`:
  `/news/…`, not `/news`), in path order. Preview has none.
  - Parts beside the index, numbered from 1. A part ends after a path whose SHA-256 starts below 2³²/5000, and before
    10,000 addresses or 2 MiB would be passed. So one page more or less changes the part it is in, and can split it,
    join it with the next one, or move the ends that a limit set, up to the next end by hash. New text changes nothing.
  - `sitemaps/sha256/<hex>` holds the index and each part (`application/xml`); `sitemap-manifests/sha256/<hex>` the
    canonical manifest `{schema: "sitemap/1", origin, target, access, index, urls, parts: [[first path, digest,
    addresses], …]}`, where `access` is the digest of the code's `access.yaml` or null. Both are create-only and stay
    with their release, like every object of one. The files go up first, then the manifest, then the site release.
  - The site release names it in `sitemap_files: {origin, target, parts, urls, manifest}`, never the list. Every live
    release of code that asks has the field, with the live origin it was made for (null: none). Without files it counts
    nothing and says why in `none` instead of a `manifest`: `no-address`, `no-pages`, `closed` (by `access.yaml`, or by
    a delivery that closes pages without it) or `off` (a rollback went on without, below). No field: the code does not
    ask, or an engine made the release that knows no sitemap. Such a release gets its files with the next operation that
    makes a release: the code decides what is built, never the missing field.
  - The result of a live operation has `sitemap: {target, urls, none, why}`, that of a preview also `changes: {added,
    removed}` against what live shows; nothing is stored for a preview. `sites.status` has `live.sitemap`, where `none`
    is also `address-changed` while the files are for another live address than the site has.
  - `publish` of pages that are live as they are and `code release` of the live code still make a release when the
    record of live says `off`, or has another origin than the live address has now; also after a lost race and for the
    same deployment sequence. That is how a new live address gets into the files. Nothing else is looked at for it. A
    rollback to what is live is always `noop`, and a migration with the sequence of the newest deployment stays a rerun:
    it would bring its pages along.
  - A release refreshes all HTML when `sitemap_files.origin` differs from live's, and when live's release does not say
    for which address it was made. Pages that come or go do not.
  - At most 50,000 parts, 2,047 characters an address, and 12 MiB each for the index and the manifest, which a Worker
    reads whole. More refuses the operation (`PUBLISH_SITEMAP_LIMIT`); nothing is truncated. An `access.yaml` that is
    listed and cannot be used refuses it too (`PUBLISH_INDEX_INVALID`).
  - Right before every write of the live reference, the first, one sent again by recovery and one of a replacement,
    the listed `access.yaml` of code that asks for a sitemap, and the manifest and each file that the release names,
    must be in the store and match their digests. This holds for a release without files too, also with `none: off`.
    Else the operation fails (`PUBLISH_INDEX_INVALID`) and live is unchanged, also for a rollback: started again, it
    is built anew.
  - **Rollbacks.** Both kinds build the sitemap from their final content and code like every other operation, and ask
    nothing: a rollback opens pages again, and a person confirmed it. So the sitemap never lists a page that a
    stranger cannot open by the rules of the same release. When the list cannot be planned within its limits, or its
    files cannot be stored, while the release of a rollback is built, that release has none (`none: off`, with the
    origin) and the message says why; the next publication tries again. A listed `access.yaml` that is lost or damaged
    is no such reason: it is code, and fails the rollback.
  - A full rollback builds with the target release's settings. A code-only rollback also needs the live
    settings to compare compilation policies. Only legacy releases need a separate settings file read.
- **Routes of the indexes** (§8.1). Live: `GET`/`HEAD <target>` from the release `refs/live.json` selects. The plain preview host serves the preview release's, protected as every preview response. Branch hosts answer `404 no-store` with `X-Index-Unavailable: branch-host`. There is no digest-addressed index route.
- **Delivery of the sitemap (2026-12-31).** On live, every address that ends in `.xml` belongs to it: no page, index or
  redirect can have one. `GET` and `HEAD` of them are finished here, whatever the release declares: before a response
  cache is asked or written, and before the access rules for pages. Each answer is decided anew from the reference of
  live, its site release, the declared `access.yaml` and the manifest, as the store has them now, each against its
  digest. Node, the Worker and the read broker decide with one function:

  | What is found | Answer |
  |---|---|
  | The file of the address | `200`, or `304` for its `ETag`; `application/xml` |
  | The release has no such address, or no sitemap at all | `404` |
  | A preview or a branch host, which may run without a password; nothing is read | `404` |
  | A `deny` matches one of its addresses, or its code has no `access.yaml` and the delivery closes pages then | `404` |
  | The files are for another origin than the delivery's own live address | `404`; the broker does not compare it |
  | The listed `access.yaml` or the manifest is missing, damaged or of another release | `503`, `Retry-After: 30` |
  | The file has to be read, and is missing or damaged | `503`, `Retry-After: 30` |
  | The store does not answer, or the broker does not find the file in what is live by then | `503`, `Retry-After: 30` |
  | Any emergency restriction is in force: the files do not say whose pages they list | `403` |

  A handler that has read a file keeps it in memory under its digest, and may answer with it when the store has lost it:
  the bytes are the right ones. Every answer is `Cache-Control: no-store` without `CDN-Cache-Control` or `Cache-Tag`. The
  log says once for a release why its files are not shown. A service token opens nothing more. The read broker gives out
  the manifest and the one file of the route. Its decision about a sitemap is final, also for an older delivery that
  asks for the sitemap of `query.yaml`.
  - **Refresh.** A commit that brings the first sitemap, takes it away or moves its target refreshes everything that can
    change (`all_mutable`), because a cache may still have what those addresses answered before. Another number of parts
    refreshes the target and the parts that come or go; more than 100 of them, everything that can change.
  - **Caches.** No cache of the engine's keeps such an address, whatever an engine before it stored there. A Worker
    decides before it looks into its cache. Both Varnish configurations pass every address that ends in `.xml`, whatever
    its query string, unless it is code, media or below another reserved prefix. The server writes its configuration at
    each start, and the Varnish of `foliwake docker` loads it within seconds. So neither an update nor a way back and
    forth needs a purge. A cache that is not the engine's, such as a CDN in front, follows `no-store` from then on; what
    it kept before has to be purged there once.
- **Computed properties (amendment 2026-12-30).** A name with a dot is a value the engine works out, never text of the
  author; no page field name has a dot. There are two, `image.src` and `image.srcset`; any other is refused with the
  allowed names (`QUERY_CONFIG_INVALID`).
  - The cell of `image.src` is the URL of the page image, `entry.metadata.image`, which the page names or
    `pageImage: first` chose (content-components.md §2.2), or `""` when the entry has none. A page field `image` listed
    as `image` stays the author's text. The site's `head.image` is never used: it is a fallback of link previews only.
  - On **live**, an engine media URL (`/media/<sha256>.<ext>`) is under the `delivery.assetPrefix` of the site
    release's own code release, by the rule that rewrites page bodies (§7). In a **preview** it is `/media/…`: the
    preview host serves its pages without the prefix. The entry's metadata is the same in both.
  - The cell of `image.srcset` is the text of a `srcset` attribute, `<url> <width>w, …`, widths ascending: the
    candidates of the page image that the entry records (`metadata.image_srcset`, §3.1). They are the ones a body has
    for the same picture. An entry without them gives `""`; they are never derived from `media` or from a stored body.
    On **live** every engine media URL among them is under the asset prefix, as `image.src` is, and the URLs of a CDN
    that resizes the images stay as they are. In a **preview** of a site with such a CDN there is one candidate, the
    stored file (`image.src`) at its own width: the CDN serves live images only. The attribute `sizes` is the reader's.
  - A cell has at most 1,000 characters (code points), as every other. Four sizes under the engine's own URLs are below
    that with any asset prefix. With a CDN whose host name has about 100 characters or more they are not: the live
    operation is refused (`PUBLISH_INDEX_LIMIT`, naming the index, the property and the page's ID), although the
    preview, with its one candidate, was built.
  - The prefix is applied when the index is built, not when it is served. `site.yaml` is part of the code release and a
    site release pairs an index with exactly one code release, so a changed prefix always comes with a new site release
    and new indexes. The digest, the ETag, the purge scope and a full rollback therefore need no rule of their own.
  - An index that lists a computed property has extractor version 2. Every other index keeps version 1, and with it its
    bytes, digest and ETag.
  - Entries published before the amendment work: nothing is compiled again and no body is read. Those from before
    `metadata.image_srcset` have `image.src` and an empty `image.srcset`, until their page is published again.
- **Older engines (amendment 2026-12-30).** These things in `query.yaml` are refused by a publisher from before this
  amendment: the names `image.src` and `image.srcset`, and an index with 11 to 20 properties, whatever they are. The
  last leaves no other mark: without a computed property such an index has extractor version 1.
  - That publisher refuses new code with any of them (`CODE_RELEASE_INVALID`). With such code live, its publications,
    unpublications and previews fail with `PUBLISH_INDEX_INVALID`, and live is unchanged. Its full rollback to a release
    whose code has none works.
  - An older origin or Worker serves these indexes as they are: it neither parses `query.yaml` nor depends on the
    extractor version.
  - So every publisher of the site, and `@foliwake/site-check`, is updated before a code release uses one. Before a
    publisher is downgraded, a code release that has none is live again.

### 3.8 `robots: noindex` and `robots.txt` (2027-01-01)

Both are read from the release that answers, at the moment of the answer. No record has a new field, no operation
builds or purges anything for them, and a release of any age and by any engine is served by the same rule.

- **`robots: noindex`.** A composed live page whose entry has the page field (`isNoindex` of
  `@foliwake/release-formats/advertised`, the rule that keeps it out of the sitemap: the word `noindex` or `none`, in
  any case, alone or among other words) is sent with `X-Robots-Tag: noindex`, on `200` and `304`, by Node and by the
  Worker. A publication that changes only the field changes the entry, so the ETag, and refreshes the page like any
  other change of it. Other words of the field are not sent. The plain body, a preview and a closed page had the
  header before, for every page.
  - **The validator says what the answer says.** The `h1-` validator of a page has a part `added` for what the engine
    adds to its answer on top of the entry and the code: here `{"X-Robots-Tag": "noindex"}`. Only a page that is sent
    with such an addition has the part, so every other page keeps its ETag byte for byte. A page that had the field
    before the delivery was updated gets a new ETag with the update, though its entry is the same: a copy from the
    engine before is not confirmed with `304`, and the header reaches whoever asks again. Whatever else the engine
    comes to add to an answer goes into the same part.
  - A cache that kept such a page from before the update sends its copy, without the header, until the copy ends:
    at most 5 minutes in a Worker's cache (§8.6.3), in Varnish and in a CDN in front (`max-age=300`), longer only
    while the origin is down. `foliwake docker update` refreshes all HTML in its caches. No cache format is raised.
- **The route.** On live, `GET` and `HEAD /robots.txt` answer with the file `robots.txt` of the live code release
  (§3.2), when that release lists one. Anybody may read it: the access rules for pages are not asked, and a service
  token changes nothing. It comes before a redirect from the address, which a table stored earlier may have.
  - **Without the file nothing answers there but what answered before**: the page that is not found (`404`, kept as
    one), a redirect from the address, or `401` from a delivery that closes pages. The decision is made where a
    missing page is found, from the records that request has read anyway, so such a site makes the same store reads
    in the same order. Preview and branch hosts have no such route, whatever their code lists.
  - **The `Sitemap:` line.** When the release has files of a sitemap (§3.7) and this delivery would answer `200` for
    its index at that moment, by the decision of the sitemap's own route and under the same emergency restrictions,
    the body ends with `Sitemap: <origin><target>`, after a line break if the file does not end with one. A file that
    has a line `sitemap:` of its own, in any case, is sent as it is. In every other case the file is sent as it is too:
    no sitemap, one that is closed, one for another live address, an emergency restriction, or records of it that are
    lost or cannot be read. The log says once for a release why the sitemap is not shown. A failure of the sitemap
    never fails the file: crawlers read a `robots.txt` that answers `5xx` as "fetch nothing".
  - **Answers.** `200` or `304` with `Content-Type: text/plain; charset=utf-8`, `ETag: "r1-<sha256 of the body>"`,
    `X-Site-Generation`, `nosniff` and `Cache-Control: no-store`, without `CDN-Cache-Control` or `Cache-Tag`: the last
    line can change with any publication, and nothing is purged for it. The file is read from the store for each
    answer and checked against its digest; missing or damaged is `503` with `Retry-After: 30`. An emergency restriction
    that matches `/robots.txt` is `403`.
  - **Caches.** The answer is never kept. What a cache kept of the address before the file came is the page that was
    not found; the code release that brings the file refreshes all HTML, and without that purge the copy ends after
    60 seconds in Varnish and 5 minutes in a Worker's cache. No Varnish rule is needed.
  - **The read broker** gives a delivery that serves `/robots.txt` the manifest of the sitemap, and only when its own
    decision would show the index to anybody; never the index or a part. The file itself is a code file, which is
    public like every code file (`/code/<cd>/robots.txt` answers too).
  - **Redirects.** A row from `/robots.txt` is still accepted and still stored. It answers while the live code has no
    file, and is passed over without a word while it has one.
  - **The working folder.** The file is an input of the code like `site.yaml`: one that is not committed, or changed
    since, refuses `code prepare` (`CODE_INPUTS_DIRTY`, which names the file) until it is committed or removed.

### 3.9 One page in several languages (2027-01-01)

`languages` in `site.yaml` (`@foliwake/release-formats/language-settings`) says which pages of a site are one page in
several languages. Nothing is stored for it: the rules below (`language-groups`, `language-changes`) are pure
functions of a release. A delivery works out the links of a page for each answer; an operation names the pages whose
links change. An engine from before this section refuses the key: it answers `503` for every page of live code that
has it, so the deliveries are updated before such code is released.

- **Setting.** `folders` (or `endings`, below): 2 to 100 folders (`/` or a page path), each with a tag: a language of ISO 639-1, an optional
  script of ISO 15924 and an optional country of ISO 3166-1, in one spelling (`en-GB`, `zh-Hant`). No folder and no
  tag twice. `default`, optional, is the tag of one folder.
- **Groups by address.** A path is in the longest folder that has it, by whole segments; `/` has what no other folder
  has, and a path in no folder is in no group. The rest of the path names the group, `/` for the folder itself:
  `/prices`, `/de/prices` and `/uk/prices` are one, `/` and `/de` another. An address counts for a folder only when
  that folder is its own place: `/de/x` is never the page `/de/x` of the folder `/`.
- **Or by the end of the address.** `endings` in place of `folders`, one of the two, in the same form:
  `endings: { /ru: ru, /en: en }` makes `/lessons/signs/ru` and `/lessons/signs/en` one page, and `/ru` and `/en`
  another. Every rule here holds for it read from the other end: the longest ending, whole segments, what is left
  names the group, `/` has what no other ending has.
- **Members.** A page of the release at such an address that is no header or footer, that anybody may read (§3.7,
  "What may be advertised", without the `noindex` rule), that the delivery does not close by an emergency
  restriction, and whose authored `lang` has the language of the folder's tag, and its script when the tag has one.
  Countries are not compared. The engine writes no `lang`: a page without one, or with another language, is left out,
  and the others keep each other. No token makes a group larger.
- **What a page is sent with.** Search engines: every member without `robots: noindex`, itself too, in the order of
  the tags, then `x-default` for the member of the `default` tag when it is among them; nothing unless the page is one
  of at least two such members. The site's code: every member, also one with `noindex`; nothing unless the page is one
  of at least two. Both come from one resolution, so each member works out the same set and links are mutual.
- **Cost.** One lookup of a page for each folder, whatever the size of the release.
- **A change.** For the paths whose pages came, went or changed, each group is worked out once before and once
  after, and exactly the pages that are sent with other links or other facts are named. A page that is alone before
  and after names none.
  This holds while both sides have the same code and the same header and footer pages. Other code, and a page that
  becomes or stops being a header or footer, refresh all HTML, which is decided first (`chrome-purge.ts`).
- **Left out.** The result of an operation has `leftOutLanguages` when pages of it are left out, and no free text
  for it: `pages` (all of them), `groups` (the first 20) and `omitted` (how many more groups). A group is one folder
  or ending and one reason: `where` (`folder` or `ending`), `place` (`/de`), `tag` (the `lang` that fits), `reason`
  (`no-lang`, `other-lang`), `pages`, and `paths`, the page paths of the first three. Core passes the fields on as
  they are (`operationResultSchema`), also for an operation that recovery settled; page paths in fields are not
  hidden as those in a message are. A client writes its own words: the dashboard lines among the warnings of the
  result, `foliwake dev` a warning `CONTENT_LANGUAGE_LEFT_OUT` on each such working page.
- **Delivery.** A composed live page of a delivery with a live address is sent with
  `<link rel="alternate" hreflang="<tag>" href="<origin><path>">` for each link of its set, after the canonical
  link, in place of the one link to itself that a page with `lang` has otherwise. The set is part `alternates` of
  `added` in the page's validator (§3.8): a page with a set gets another ETag when its set changes, and a page
  without one keeps the ETag it always had. No compose version and no cache format changes. The rules are the
  delivery's own: `access.yaml` as it reads it for the release, closed pages on a delivery that closes pages without
  rules, and its emergency restrictions, at the moment of the answer. An `access.yaml` that cannot be read closes
  every page for the links and never fails the page: a delivery that applies no rules to pages serves it with its
  own link, and logs a line. Preview and branch hosts send no links.
- **For the site's code.** A composed page with counterparts has, after these links, one element
  `<script type="application/json" data-foliwake="translations">` whose text is the JSON list of
  `{"lang": <tag>, "path": <path>}` of its members, itself too, in the order of the tags
  (`@foliwake/release-formats/translations`). Every `<` in it is written `\u003c`, so no text ends the element. It
  is no script type: a browser runs nothing, and the strict policy (`delivery.csp`) names no source for it. Paths,
  so it needs no live address. The list is part `translations` of `added` in the page's validator; a page without
  counterparts has no element and keeps its ETag. Live: the members as above, by the `languages` of `site.yaml`,
  which a live page reads anyway. The plain preview host and a branch host: the members among all pages of the
  preview that are no header or footer, whatever the rules of the code close, by `languages` of the shell of the
  code they compose with (`shell.json`, §3.2: the settings as code preparation read them, only in the shell of code
  that has the lines, so no other shell changes). A preview reads no settings file for it; a code release whose
  shell has no such part gives a preview without the element. `foliwake dev`: the same among the working pages;
  `--remote` passes on the element of the remote page. The plain body, website history and review routes have none.
- **Operations.** A publication, an unpublication and a full rollback to the same code add the pages whose links or
  facts change to the paths they refresh, worked out anew for each attempt, so also after a lost race. Their result
  names the left-out pages among their own; a code release, a code rollback, a migration and a full rollback that
  brings other code, which refresh all HTML, name those of the whole site; a preview names those of all its pages,
  by the code that goes live with it.
- **Bounded, not immediate.** A kept copy can name a counterpart that was closed for up to 5 minutes after an
  emergency restriction or a failed purge, and longer in Varnish or a CDN while the origin is down.

### 3.10 Lookups

A lookup is the public part of one collection, answered as JSON ([structured-content.md](structured-content.md) §3.5,
§5.8). Its objects are written once, are named by their digests, and are shared by both channels like media:

| Key | Content |
|---|---|
| `lookups/files/sha256/<hex>` | the records of one language and scope, as they are answered: `{"language","records":[{"fields","key"}],"scope"}`; `scope` is `null` for a collection without scopes |
| `lookups/versions/<hex>.json` | `{schema:"lookup-version/1", fields, defaultLanguage, scoped, files:[{language, scope, digest, bytes, count}], media:[{reference, version, picture}]}` |
| `lookups/history/sha256/<hex>` | `{schema:"lookup-history/1", collection, versions:[{version, at}], withdrawn:[{version, at}]}` |

All three are canonical JSON (§5), a file with the numbers its author wrote, as RFC 8785 writes them. `fields` is
sorted, `files` by language, then scope.

**The version is `cp_` and the SHA-256 of the version object.** So a new version comes from a public value of an
included record, from another set of records, fields, languages or scopes, and from another default language. It does not
come from private fields, the order of rows or of `fields`, the mapping, the address of the lookup, or site code that
gives the same values.

**Pictures.** A value `asset:<path>` or `asset:~<id>` names an item of the media catalog
([media-catalog.md](media-catalog.md) §6), where it is the whole value of a `string` field, or a whole text at any depth
of a `json` field. In the record it is the picture that the item is at the preview:

```json
{ "height": 600, "src": "/media/<sha256>.jpg", "srcset": [{ "src": "/media/<sha256>.jpg", "width": 480 }],
  "type": "image/jpeg", "width": 900 }
```

- `src` is the largest file and `srcset` every width, the smallest first, as on a page; for an SVG it is empty. The
  addresses are paths on the site's own host, public and permanent. Where a CDN resizes, those of `srcset` are the CDN's.
- A preview asks the catalog which version a name means now; `media` of the version object keeps each name with that
  version, `<item id>@<n>`, and its picture, sorted by name. Whatever makes the records of a stored version again (a
  publication, new code, a recovery) takes the pictures from there and does not ask the catalog. A picture that is
  replaced in the catalog gives a new version of the lookup at the next preview.
- A name that means no picture that can be shown (no such item, in the trash, a file, over the limit of an image, on a
  site without a catalog) refuses the lookup, and the message has the record, the field and the name. New code that shows
  a name the stored version has no picture of is refused as code that cannot read the source.
- The files are written before the version object. Before a live write the store is asked whether it has each of them; with
  `FOLIWAKE_VERIFY_EXISTING=1` each is read and compared with its name. A preview makes a file again that went.
- A delivery reads the version objects only when a picture is asked for that no page lists. A damaged one takes away the
  pictures of its lookup (`503`), not pages or code.
- A file is delivered when a committed release of the channel has it in a page, or in the version a lookup had in it. So
  the pictures of earlier versions stay, also those of a withdrawn one.

`versions` of the history lists every version that was live, in the order they first were, and `withdrawn` those that are
not answered any more. A reader refuses an object that is not exactly in its format. Golden vectors:
`packages/release-formats/vectors/lookups.json`. At most 5,000 versions.

**In a site release** `lookups` has an entry for each collection with one; a release without any has no such member, so
its record keeps its bytes:

```json
"lookups": { "recipes": { "target": "/data/recipes", "source": "cv_…", "version": "cp_…", "history": "sha256:…" } }
```

`source` is the private version of the collection ([structured-content.md](structured-content.md) §4.5), and `version`
its projection by the code of this release. Both are absent while nothing is current. A preview has no `history`; a
lookup that only live had once is there with its `target` alone.

**In a preview.** A full preview derives every lookup of its code from the snapshots its pages were pinned with. One that
cannot be built keeps the version live has, and the answer says why. An update of some pages keeps the lookups of the
preview it updates; `collections` in the request renews the named ones, with pages or alone. A lookup that was asked for
by name refuses the operation when it cannot be built (`PUBLISH_LOOKUP_REFUSED`), for instance when a required text is
missing in one language. From a full preview that left it as it is on live, nothing new of it can be published. Preparing a migration takes live's
present `source` of every lookup, projected by the new code; only the collections it names are read again. One that is not
named and that the code cannot read refuses it (`PUBLISH_COLLECTION_RULES_CHANGED`).

A version is the projection of its `source` by the code of its release, so what other code projected is projected again
from the store when the code's rules can read it (§6.8 there). That holds for an operation that is tried again over other
live code too. It records for each named collection the target, source, version and code of its choice and of what it
started from. When another preview was saved meanwhile, the same choice there is no conflict, an untouched start is
replaced, and anything else is `PUBLISH_CONFLICT`. When live code no longer has the lookup of a named collection, the
update is refused (`PUBLISH_BAD_REQUEST`), never saved without it.

The files are written before the version object, and both before the release record. The checks for credentials and for
marks of closed blocks are those of entities in pages (§5.3 there); they run before anything is written.

**On live.** Every operation that writes a live release makes its lookups in one place:

| Operation | What is current | |
|---|---|---|
| publication of pages, unpublication | what live has | |
| publication with `collections` | `source` and `version` of the reviewed preview (`expect` is required); the content source is not asked again, and the version is made once more of its `source`, so that a value which became a credential since is refused (`PUBLISH_PREVIEW_CHANGED`) | no page is rendered for it; pages named too go live in the same commit, and `operation.collections` has the names |
| code release | the `source` of live, projected by the new code | one that the code cannot read refuses it (`PUBLISH_COLLECTION_RULES_CHANGED`): a migration that names the collection reads it again. New data that waits in a preview never goes live with code |
| code rollback | the same | one that the code cannot read gives way to the version that was live with that code, and the answer says so |
| migration | as a code release; of the collections that its commit names, the reviewed versions | naming one needs the right to publish live. If it was published since the live release that the preview was made over, it is `PUBLISH_SUPERSEDED`, and so is a migration that ends a lookup published since |
| full rollback | those of the release it returns to | a withdrawn version is left out, and the answer says so |
| withdrawal (`collection_withdraw`) | what live has, without the withdrawn ones | `operation.collections` has the name; `operation.undo: true` when versions are answered again |

- **When live moved on**, one rule decides for each named collection, the same as for a preview: live has the chosen target,
  source and version already, and there is nothing to do; live still has the target, source and version it had at the start, and the
  choice is taken (a preview also where other live code made the version of the same source); or somebody else changed them, and it is a conflict (`PUBLISH_CONFLICT`). When new code waits in the preview, live code must make the same version of the source
  (`PUBLISH_PREVIEW_CHANGED`).
- **The history always comes from the live release that is replaced**, and a version that goes live is added to it. So
  the history that committed live names lists exactly what was live, later versions than a rollback's included, and a
  prepared release that was lost is in no history.
- A lookup with a history is never dropped: when its collection or output leaves the code, its entry keeps `target` and
  `history`, and its address stays reserved. New code whose index, JSON output or other lookup stands at `<target>.json`
  or below `<target>/` is refused (`LOOKUP_TARGET_TAKEN`) as a code release, as a migration and in a preview. A rollback
  to code that has an index there is not stopped: the index then answers at its address in place of the lookup.
- **A lookup keeps the address it was first live at.** Code that gives it another one is refused
  (`LOOKUP_TARGET_CHANGED`) as a code release, as a migration and in a preview, and the message names the address to
  write: another address is another collection. A rollback to such code goes on with live's address, and so do the pages
  that are previewed and published on it. Naming the collection is refused there, in a preview and a publication, until
  the code has live's address again.
- A full rollback that changes only the `source` of a lookup is a release too: code that comes later projects it.
- From 4,000 versions on, a publication says that the limit of 5,000 comes near.
- Right before every live write, a recovery's included, the history, the version object and the files that the release
  newly names must be there with their digests (`PUBLISH_LOOKUP_DAMAGED`). Before a recovery sends a write again, each
  version that it makes current is made once more of its source, as the operation did, so a value that became a
  credential since is refused (`PUBLISH_LOOKUP_REFUSED`). A full rollback makes none again: its versions were live.
- **Withdrawing.** A withdrawal names a collection, versions that were live and the live release they were read from;
  it never rebases (`PUBLISH_SUPERSEDED`). Its release has the versions under `withdrawn` in the history, and live answers
  `410` for them in every language, scope and key from the commit on. If the current version is among them, nothing is
  current until the next publication, also after an undoing. Every later release keeps the list. A publication or new code
  that would make a withdrawn version current is refused (`LOOKUP_VERSION_WITHDRAWN`). Undoing takes the versions out of
  the list. No stored file is deleted.
- **How fast a withdrawal is.** Each request that begins after the commit gets `410` from the origin. An answer that was
  being made at that moment may still go out. Everything mutable is cleared from the connected caches right after the
  commit, and once more when the settle delay is over (15 seconds by default), which drops an answer that came late. When
  clearing fails, or an answer comes later still, a cache can hold a copy for up to a day. An undoing clears nothing,
  because a `410` is never kept.
- `<target>.json` is purged when its version, or whether there is one, changes.
- Retained are the objects that a history of live names, and every `source` of a retained release. Nothing is deleted.

**Answers** (`GET` and `HEAD`, also on the plain preview host; branch hosts have none):

| Address | Answer |
|---|---|
| `<target>.json` | `{"count","defaultLanguage","fields","languages","scopes","version"}` of the current version; `scopes` is `null` without scopes |
| `<target>/<version>/<language>/<scope>.json` | the stored file: every record of the scope, sorted by key |
| the same with `?keys=a,b` | those records in the asked order: 1 to 100 keys, one place for each, `null` for an unknown one; at most 5 MiB. An encoded comma (`%2C`) is a comma, and another address for caches |
| `<target>/<version>/<language>/<scope>/<key>.json` | one record |
| `<target>/<version>/<language>.json`, `…/<language>/<key>.json` | the same for a collection without scopes |

- **Caching.** The current version is kept as an index is: `public, max-age=0`, `CDN-Cache-Control: max-age=300,
  stale-if-error=86400`, and it has `X-Site-Generation`. Answers of a version are `public, max-age=86400` for browsers
  and caches, and not `immutable`, because a version can be withdrawn: a purge of everything mutable drops them. Every
  answer but an error has an `ETag` of the form `"l1-…"`, and `If-None-Match` gives `304`. Other query parameters are ignored, with one
  exception: at a `.json` address in lower case a malformed or repeated `offset` or `limit` is the plain `400` of an index
  (§3.7), which is answered before the release is read.
- **Errors** are `{"error":{"code","message"}}`; clients decide by status and `code`:

| Status | `code` | Kept by caches |
|---|---|---|
| 400 | `bad_keys`; `list_too_large`: the records asked for have more than 5 MiB | no |
| 404 | `not_published`: nothing is current; `unknown_language`, `unknown_scope`, `unknown_key` | 60 s |
| 404 | `unknown_version`: never live here, or misspelt | no |
| 404 | `not_served`, with `X-Lookup-Unavailable: delivery`: a delivery that answers no lookups | no |
| 410 | `withdrawn` | no |
| 503 | `unavailable`, with `Retry-After: 30` | no |

- **Which addresses are a lookup's.** Those that the release names: `<target>.json`, and every address below `<target>/`,
  in which each mistake is one of the errors above. It is decided after the release is read, and an index or a page at the
  address goes first. So a site without a lookup has all its addresses for itself. When the reference or the release cannot be read, nobody knows that the address is a
  lookup's: the `503` is then that of any address, in HTML. A branch host answers all of them as it does an index (§3.7).
- **An old version is proved in constant work**: the live reference, its site release, the history; then the version
  object and one file. Only the reference is read for every request. The others are kept in memory by digest, a file as
  three times its size, in the 64 MiB that indexes use; requests that miss together share one read.
- **In core** `channels.preview` and `channels.publish` take `collections`, `channels.changes` (without `select`) and
  `sites.status` tell what waits, at most 50 records of each kind by scope and key; a changed record is one with a change
  in any field, also a private one. `channels.changes` leaves them out for a sign-in key that may only work on pages.
  `channels.rollbackChanges` names the collections whose records go back too. `channels.withdrawChanges` reads
  what `channels.withdraw` would change. Publishing and withdrawing need `publish.live`, and a sign-in key that may only
  work on pages does neither (`KEY_FORBIDS`).
- **A request is answered as live was when it began**: the reference is read once, first. So an answer that is being
  made while a version is withdrawn may still have that version.
- A list is sent from the records in memory and never built whole; `HEAD` and `If-None-Match` send none of them.
- A preview answers its own version, and all others by the history of live, so a withdrawal counts there at once: a
  withdrawn version of its own is `410`, and its `<target>.json` is `not_published`. The history is that of the
  collection, whatever address the preview gives its lookup.
- A preview host answers a lookup at the address of its own preview only. New code there may move a lookup that was never
  live; when the lookup goes live at the old address meanwhile, the preview host has the ordinary `404` at that one
  until the next preview. Live is not affected.
- A delivery with access rules, a response cache of its own or bounded reads (the Cloudflare Worker) answers every address
  of a lookup `404 not_served` with `X-Lookup-Unavailable: delivery`. It reads the release, and its access rules come
  first, but nothing of the lookup.
- The provider of `readers` is never asked, and no answer depends on the reader.

## 4. The commit point

**The commit point is the successful conditional PUT of `refs/live.json` with `If-Match: <base.ref_token>`.** Before it, nothing public changes. After it, the new site release is authoritative, even if SQLite, the publisher or the network fail before anyone learns of the success.

Publish sequence (all operations):

1. Accept the request; record `requested` with `base` read from `refs/live.json` (body + store token).
2. Build or select immutable artifacts; upload bodies, media, code files, query index objects and sitemaps (§3.7) and records create-only. Record `prepared`.
3. Record `commit_pending` with the full target (and its purge scope, including the changed index targets, §8.4).
4. PUT `refs/live.json` with `If-Match`. On 200: record `committed` + `invalidation_pending` with the commit time.
5. Run invalidation (section 8); on acknowledgement record `done`.

SQLite and the store share no transaction. Steps 3 and 4 are ordered so that any committed reference is always explainable from a durable intent or, if SQLite is lost, from the site release record itself.

### 4.1 The size gate of the release records (added 2026-12-20)

A Worker reads a release record whole, up to 12 MiB (§8.6.6). A release whose record is larger cannot be read,
and every page of the site fails. So before step 3 of every operation that writes a reference (init, publish,
unpublish, preview, unpreview, both code operations, both rollbacks, migration prepare and commit, and each of
their rebases), the publisher measures the canonical bytes of the target's site release and content release.

- **Budget.** The configured record budget: 12 MiB by default, the Worker's limit
  (`WORKER_READ_LIMITS.maxObjectBytes`). The publisher option `maxRecordBytes` sets another; there is no site setting
  yet.
- **Over the budget.** `RELEASE_RECORD_TOO_LARGE`, with each record's bytes, the budget and the entry count. The
  operation fails before `commit_pending`: nothing is written to a reference.
- **No exception.** Over the budget is always refused, on every path: first releases, rebases, and recovery of an
  intent the gate never measured. Tabular-data Q24 proposed a warning in a site's first release instead, so that an
  upgrade stops no existing site. It is intentionally not built: under the beta rule (no legacy, no mixed-version
  compatibility paths) and with every site we run far below the budget, it protects no one, and it would need
  evidence in the store of which releases were made under the gate.
- **Recovery.** What the gate measured, and the budget, are saved with the intent before `commit_pending`
  (`record_gate`). Before recovery resends a reference write, it checks that evidence; without it (an intent the
  gate never measured) or under another budget it measures again. A refusal there takes the path of a failed
  review: the first write is fenced, or a create-only one is held (§6.6).
- **No extra store requests.** Records the operation uploaded are measured from their bytes; other records through
  the publisher's record reader, and sizes are remembered by key, so a rebase that reuses a record does not read it
  again. Only a release over the budget reads more: its content release, for the entry count in the message.

## 5. Canonical serialization and identity

**Records.** JSON records are serialized with the JSON Canonicalization Scheme, [RFC 8785](https://www.rfc-editor.org/rfc/rfc8785) (sorted keys, no insignificant whitespace, UTF-8). Records use strings, integers, booleans, null, arrays and objects; booleans cover descriptor/intent flags and null covers absent optional metadata. A digest is `sha256:` + lowercase hex SHA-256 of those bytes.

**Bodies and files.** HTML bodies are hashed exactly as stored: UTF-8, LF line endings, renderer output bytes with no re-serialization. Code and media files are hashed byte for byte.

**IDs (proposal).** Content and code release IDs are derived from the digest of their canonical record (`cr_<hex>`, `cd_<hex>`), so identical inputs deduplicate and retried uploads are idempotent. Site release and operation IDs are opaque unique IDs generated once and stored in the intent before upload, so retries reuse them.

What each value affects:

| Value | Content identity | Code identity | Final HTML response (ETag) |
|---|---|---|---|
| HTML body bytes, page metadata (`title`, `description`, `components`), media keys, `html_contract` (the entry) | yes | no | yes, via the entry digest |
| `source_digest` (snapshot digest) | yes (record), not output | no | no |
| Code files, `shell.json`, `components/components.json`, `html_contract` | no | yes | yes, via code release ID |
| Origin composition logic version (`compose/3`) and channel (`live`/`preview`, emitted as `data-env`) | no | no | yes |
| Site release ID, parent, operation, timestamps, generation | no | no | no |
| Store ETag / CAS token | no | no | no |

**Entry digest** = digest of the canonical entry object `{page_id, body, metadata, media, html_contract}` (excluding `source_digest`). `base_entry` and `snapshot_entry` in intents use this digest.

**HTML ETag** (proposal):

~~~text
ETag: "h1-<hex of sha256(JCS({entry: <entry digest>, code: <code release ID>, compose: "compose/3", env: "live"}))>"
~~~

*Amendment 2026-12-03 (compose/5, site chrome):* a page of a shell with `chrome` also shows the bodies of its header and footer fragment pages (section 7), which are other entries of the same content release. The validator then also has `chrome: {<slot>: {page_id, body, media}}` for each fragment shown, so an edit of a fragment changes the ETag of every page that shows it, and nothing else does. A page without shown fragments has no `chrome` key; every HTML ETag changed once with `compose/5`, and the response cache format is `v8`.

The ETag identifies the complete response, including shell/code identity, as 09 §2 requires. `compose/2` (the shell links component stylesheets, section 7) replaced `compose/1`, and `compose/3` (the shell applies the page's template, section 7) replaced `compose/2`, so every HTML ETag changed once with each of those engine versions. The response cache format changed with `compose/3`, because cached responses bypass composition. It deliberately excludes the site release ID and generation. A content publish of `/questions` therefore leaves the `/` ETag unchanged, while a code release changes every HTML ETag. Composition MUST be deterministic for equal inputs so a strong ETag is valid. The origin MAY add an observability header such as `X-Site-Generation: 2`. It is not part of the ETag and is updated on revalidation.

The stored content digest identifies content only; it is never sent as the HTML ETag. Immutable code and media responses may use their file digest as ETag.

## 6. Scenario walkthroughs

### 6.0 Starting state

| | Value |
|---|---|
| Live | `refs/live.json` generation 1 → `sr_example_01` = (`cr_example_01`, `cd_example_01`), token `<opaque-token-6>` |
| `cr_example_01` | `/` → `home` entry `sha256:EXAMPLE_ENTRY_HOME_1`; `/questions` → entry `sha256:EXAMPLE_ENTRY_Q_1` |
| Working directory | `questions.md` edited (draft A). `index.md` edited with a new hero image `images/bridge.jpg` (draft B) |

Unless a scenario says otherwise, it starts from the state right after 6.1 (gen 2, `/questions` entry `EXAMPLE_ENTRY_Q_2`). 6.3 continues from 6.2 (gen 3), and 6.10 from 6.3 (gen 5). Generation numbers therefore restart in each branch; IDs stay distinct.

**Selected-page publish rule.** The new content release starts from the **current live entries**, then replaces only the selected pages with entries generated from their **pinned immutable source snapshots**. The publisher never builds a release from "everything in the working directory". A missing or unreadable source never removes a live entry; only an explicit `unpublish` removes one. A page that is live does not keep its snapshot: once published, it is served, kept and rolled back from the store alone ([content-source-plugins.md](content-source-plugins.md), retention of snapshots).

An unpublish with a [reviewed redirect table](redirects.md#publication-and-rollback) can replace the selected
page at its old path in that same release. A rebase checks which selected live owners it actually removes and
rebuilds the rules from the saved preview. Recovery of a pending write uses the prepared object and purge scope.
Removing the page alone creates no redirect.

### 6.1 Publish draft A while B also has edits

1. `op_example_02` (`content_publish`, pages `[questions]`): read live gen 1. Pin `questions.md` → `sha256:EXAMPLE_SRC_Q_2`, render, entry `sha256:EXAMPLE_ENTRY_Q_2`.
2. `cr_example_02` = `cr_example_01` entries with `/questions` replaced. `/` keeps `EXAMPLE_ENTRY_HOME_1` byte for byte. `index.md` is not read, and `bridge.jpg` is not copied to `media/`.
3. Upload body blob and `cr_example_02`, `sr_example_02` (parent `sr_example_01`). Record `commit_pending`. CAS `If-Match: <opaque-token-6>` → 200, gen 2. Commit.
4. Invalidate `/questions` only.

Outcome: only `/questions` changes. B's edits and its image remain in the working directory and, if previewed,
in the preview behind protection: the body under `preview/`, the image at its shared `media/` key, which no live
release lists. They have no public URL (§2.1).

### 6.2 Release JS/CSS

Clarification: this scenario is **explicit promotion to live**, not code preparation or branch-preview selection. Preparation copies and validates code under `code/<cd-id>/` and writes its code record (§3.2) without changing live. A reviewed branch preview and later live promotion reuse that exact prepared artifact.

1. `op_example_03` (`code_release`, `source_revision: git:EXAMPLE_REVISION_02`) pins prepared code `cd_example_02` and its original source SHA. Validate the existing artifact; do not rebuild it from a checkout or re-resolve the branch during retries.
2. Read live gen 2: content `cr_example_02`. Check `cr_example_02.html_contract == cd_example_02.html_contract` (both 1). Create `sr_example_03` = (`cr_example_02`, `cd_example_02`), parent `sr_example_02`.
3. CAS → gen 3. Invalidate all HTML (`all_html: true`).

Outcome: no Markdown is parsed, no body blob or content release is written, and all content entry digests are unchanged. Every HTML ETag changes because the code identity changed.

### 6.3 Content and code operations race

Both `op_example_04` (publish `questions`) and `op_example_05` (code release `cd_example_03`) read gen 3 with token `<opaque-token-8>`.

1. `op_example_05` commits first: gen 4 = (`cr_example_02`, `cd_example_03`).
2. `op_example_04` CAS → **412**. State `rebasing`: re-read live gen 4 (new token), then apply the rebase rule:
   - every intervening committed site release (walk from gen 4 back to its base `sr_example_03`) has kind `content_publish`, `unpublish` or `code_release`, with **no** `rollback_*`;
   - for each selected page, the current live entry still equals `base_entry`;
   - the code release now live has the content's `html_contract`.
3. All hold, so it builds `cr_example_04` from gen 4's live entries plus its snapshot, and creates a new `sr_example_05b` = (`cr_example_04`, **`cd_example_03`**), parent `sr_example_04`. Record `prepared` → `commit_pending` → CAS → gen 5.

Outcome: the content operation preserves the newer code reference. For a code-release operation that loses a race, first resolve any ambiguous commit (§6.6) and apply the same rollback barrier. Then compare the current code release with the intent's `base.code_release` and `target.code_release`:

- Current equals target: the operation is a no-op, with no CAS and no content change; it does not take ownership of the winning operation's pending invalidation.
- Current equals base: rebase onto the **current** content release, check HTML-contract compatibility, and retry CAS with a new site release whose parent is current live.
- Current differs from both: terminal `conflict` with `PUBLISH_CONFLICT`; never overwrite another code release automatically. A fresh owner request is needed to publish the losing target.

Recheck these conditions on every retry. Rebase is bounded (proposal: 3 attempts, then `failed` with a message to retry).

**Code/code race fixture:** two intents start with code C0 and target different C1 and C2. C2 commits first; the C1 intent receives 412 and must conflict, leaving C2 live and preserving current content. Repeat with both intents targeting C2: the loser is a no-op. Also test a content-only intervening commit (code rebase succeeds and retains that content), a rollback barrier (superseded), and an ambiguous successful code commit (recover it without a second publication).

### 6.4 Two edits to the same page

`op_example_06` and `op_example_07` both publish `questions` from base entry `EXAMPLE_ENTRY_Q_2`, with different snapshots (two quick publishes, or a second operator).

- `op_example_06` commits; the live entry becomes `EXAMPLE_ENTRY_Q_3`.
- `op_example_07` gets 412. Its `base_entry` (`Q_2`) ≠ live (`Q_3`), so the state becomes **`conflict`** (terminal) with diagnostic `PUBLISH_CONFLICT`: page `questions` changed since the request; re-run publish to publish the current snapshot. The publisher never overwrites silently.
- Exception: if the live entry already equals `op_example_07`'s `snapshot_entry`, the operation ends `done` as a no-op without a CAS.

Disjoint pages (A and B published by separate operations) rebase per section 6.3 and both survive.

### 6.5 Failure before CAS

The publisher crashes during upload, or the store rejects writes, while the intent is `requested`, `prepared` or `commit_pending`, and no CAS request has been sent.

- `refs/live.json` was never written, so live stays at the previous generation. Visitors see no change.
- On restart, `requested`/`prepared` intents MAY resume (create-only uploads are idempotent) or be marked `failed`. Uploaded artifacts are unreferenced orphans; the public eligibility gate (§2.1) keeps their newly prepared media and code inaccessible.
- A `commit_pending` intent is treated as `commit_unknown`, because the publisher cannot know whether the request left the process. Recovery is section 6.6.

### 6.6 CAS succeeds but the response is lost

The CAS for `op_example_02` timed out, the connection reset, or the store returned 5xx. State `commit_unknown`. Resolution:

1. GET `refs/live.json`.
2. If `operation == op_example_02` and `site_release == sr_example_02`: **committed**. Record `committed` + `invalidation_pending`.
3. Else walk `parent` from the live site release back to `base.site_release`. If `sr_example_02` is on the path, it **committed and was later superseded**: record `committed`, then still run its invalidation (it is idempotent).
4. Else it has not committed so far. If the live token still equals `base.ref_token`, resend the **identical** CAS (same body, same `If-Match`). This is safe: if the first attempt had applied, the token would have changed and the retry would get 412. If the token changed, go to `rebasing`: the first attempt can no longer apply.

A token equal to `base.ref_token` does not prove the first attempt failed: it can still be on its way to the store, and no timeout says when it no longer can. So a publication bound by `--expect`, and a migration commit, recheck the review (§3.4.1) before that resend. If the review cannot be read, the operation stays `commit_unknown`. If the review no longer holds, the operation does not end yet. It first sends a **fence**: a conditional write of `refs/live.json` with the same `If-Match`, whose body is the current ref plus `fenced_by: <operation>`. Release, generation, operation and `committed_at` stay, so the origin serves what it served and nothing is purged. Then:

- Fence applied: the token has changed, so the first attempt gets 412 whenever it arrives. Only now the operation ends `failed` with the review's code, and "Nothing was published" and "Live is unchanged" are true of the release live serves.
- Fence got 412: re-read and classify again. If the first attempt landed first, it is outcome 2: `committed`, with its invalidation, although the review has moved on since it was sent.
- No answer: re-read and classify again. After the retries the operation stays `commit_unknown` and makes no claim about live; `recover()` continues.

What this rests on: the store evaluates `If-Match` atomically when it applies a write. Every CAS assumes this, and the probe of §9 checks only that a stale token gets 412, not when a delayed request is evaluated. What stays open: until a fence applies, the first attempt can land, and it then goes live and is recorded as committed. A review checked before the first attempt was sent is not rechecked by the store. As for any publication (§3.4.1), the preview can also change between the last recheck and the CAS. A fence that applies costs other writers of the ref one lost CAS: a concurrent publication rebases, and a concurrent rollback or migration ends `superseded`. An operator restoring the bucket to old bytes would bring an old token back; no engine write does: every fence of a ref has other bytes than the ones before (`fences`, §3.4).

Outcomes 2 and 3 already committed and are recorded regardless of the review.

The publisher never "switches again" with a fresh token without first proving non-commit.

### 6.7 Crash after CAS, before purge

The CAS succeeded and `committed`/`invalidation_pending` may or may not have been recorded.

- If recorded: on restart, the invalidation worker picks up every `invalidation_pending` intent and retries with backoff until acknowledged.
- If the process died between the CAS response and the SQLite write: the intent is still `commit_pending`. Recovery (section 6.6) proves the commit and then enqueues the invalidation.
- While the purge is pending, the origin already serves the new release; CDN copies remain stale at most until their CDN TTL (section 8.1).

### 6.8 Rollback followed by a stale job retry

1. `op_example_02` committed gen 2, but its worker never learned it (6.6 not yet run).
2. The owner runs `op_example_08` (`rollback_full`, `rollback_to: sr_example_01`): gen 3 = `sr_example_08` = (`cr_example_01`, `cd_example_01`), parent `sr_example_02`.
3. The stale worker for `op_example_02` wakes up and resolves: live `operation` ≠ `op_example_02`. The parent walk from `sr_example_08` finds `sr_example_02`, so the operation is **committed (superseded)**. It does not CAS again. Republishing Q_2 is not possible from this intent.

Variant: an operation that never committed and whose base predates the rollback gets 412. The parent walk finds a `rollback_*` transition between its base and live, so the rebase rule fails and the state becomes **`superseded`**. A rollback therefore cannot be undone by an automatic rebase; the author must issue a fresh publish. Rollback intents themselves never rebase: a rollback whose base is stale ends `superseded`.

### 6.9 Full rollback

`op_example_08` above: a new site release that **copies an earlier (content, code) pair**, with `parent` = the current live release and `kind: rollback_full`. Live moves forward to a new generation; nothing points "backward", and the rolled-back releases stay in history and storage. Invalidation covers paths whose entry differs between the two content releases (including added or removed paths), plus all HTML if the code release differs. The target's `indexes` manifest is copied unchanged (verified first, §3.7); index targets whose digest differs from live are purged too. The sitemap is built again (§3.7).

Full rollback also restores the verified [redirect table](redirects.md) and invalidates changed old addresses.
A full rollback or its recovery checks readers when the target requires a higher format than live.
If that check fails, rollback is refused in full. With prefixes, page, code or rule changes purge all mutable entries.
A different table digest alone warrants a new release. [Rollback comparison](release-diff.md#redirects) shows
which rules return and which disappear.

### 6.10 Code-only rollback

`op_example_09` (`rollback_code`, `rollback_to: sr_example_01`'s code `cd_example_01`), with live at (`cr_example_04`, `cd_example_03`):

1. Check that `cr_example_04.html_contract` equals `cd_example_01.html_contract`. If not, **reject** with `INCOMPATIBLE_HTML_CONTRACT`; no site release is created.
2. Create (`cr_example_04`, `cd_example_01`), parent = current live. CAS. Invalidate all HTML.

Current content is preserved and no content body is regenerated.

### 6.11 Old cached HTML

A browser tab, CDN copy or stale-if-error response produced under `cd_example_01` contains:

~~~html
<link rel="stylesheet" href="/code/cd_example_01/styles/styles.css">
<script type="module" src="/code/cd_example_01/scripts/components.js"></script>
~~~

After `cd_example_02` goes live, that page still loads `components/components.json`, `components/accordion/accordion.js` and its CSS from `/code/cd_example_01/...`, because the loader resolves everything relative to its own URL (section 7). Those objects are immutable and retained, so the old page stays internally consistent. It never mixes in files from `cd_example_02`. Media URLs in old bodies keep resolving because `media/` is never pruned in the MVP.

### 6.12 Whole-site migration

**The compilation policy (amendment 2026-12-30).** Two keys of `site.yaml` decide how every page of a site is compiled:
`authoring` (the default dialect) and `pageImage` (content-components.md §2.2). Pages compiled under different policies do
not go live together, and one preview does not hold both:

- Code with another policy than live code is not promoted or rolled back to alone while pages are live
  (`AUTHORING_DEFAULT_CHANGED`, `PAGE_IMAGE_SETTING_CHANGED`). It goes live by the migration below. A full rollback
  restores a pair of pages and code, so it may cross the change. Without live pages the code goes live as any other.
- An entry records its dialect. It does not record `pageImage`, because that would change every entry and a missing image
  proves nothing. The setting of a release's pages is read from the code that compiled them: the live release's code, and
  for a preview `prepared_for_code`, else `code_release`. Code releases are immutable, and one without the key has the
  setting off, so every earlier release has it off.
- An operation that compiles pages keeps the policy of its compilation code (`compilation_policy`). One that an earlier
  engine left unfinished has none: its policy is read from the code it recorded, else from the code of the live release
  it started from. A preview is refused
  (`PUBLISH_PREVIEW_RECONCILE`) when its prepared pages, the pages kept from the preview before it or its copies of live
  have another `pageImage` than the code it is for, also after a rebase; the dialect is compared page by page, since a
  page may name its own. A publication that lost its CAS to code with another policy ends in `PUBLISH_CODE_CHANGED`.
  Pages are refused without evidence only when that code cannot be read.
- Update every serving process first. Versions that still parse the source can answer `503` for live
  pages when they encounter an unfamiliar key.

Strict equality leaves no page-by-page path from one HTML contract to the next, and the same holds for a change of the compilation policy in `site.yaml`. The migration replaces the site as a whole, in two steps.

**At engine deployment, before any migration.** Ordinary publication and preview fail with `PUBLISH_CONTRACT_MIGRATION_REQUIRED` from the first request, so an operator migrates straight after deploying. Existing contract 1 releases stay servable with their recorded components and templates. `code prepare` of unchanged code with a contract 1 descriptor fails. Newly prepared contract 2 code cannot be promoted over contract 1 content. Already prepared compatible contract 1 code can still be promoted, and unpublish still works. A site that never migrates stays restricted this way, and new sites start on contract 2.

**Sources first** (`sync --code <cd>`). A sync reads and checks against live code, and a default dialect decides which references are images, so content valid under the target code can be rejected, and the default cannot be promoted first. `sync --code <cd>` reads and checks against that code instead: its default and its block definitions, for this sync only. Code that is not prepared, of another contract, or impossible with the site's sources stops it. The accepted snapshot is selected like any other, so until the commit an ordinary preview or publication compiles it with live code and can refuse it, and a later ordinary `sync` checks against live code again.

**Prepare** (`migrate prepare <cd> [--add …] [--remove …]`, publisher `prepareMigration`). Requires code of the current contract that differs from live code in contract or default dialect. Live is not touched.
1. The page set is every live page, minus `--remove`, plus `--add`. A missing or invalid source fails it (`PUBLISH_PAGE_NOT_FOUND`, `PUBLISH_CONTENT_INVALID`): invalid pages are not skipped, and no live entry is inherited. Other pages in the sources stay out, and the result names them.
2. Every page is compiled against the selected code. Components and template rules are checked over the whole set against that code.
3. The result is a preview site release of the selected code, with `preview_update: "migration"` and `live_site_release` naming the live release it started from. The preview host serves this pair. A lost CAS of the preview reference ends the step: prepare again.

**Commit** (`migrate commit <sr> [--sequence n] [--rev sha]`, publisher `commitMigration`).
1. The preview reference must still name this release, and `live_site_release` must still be the live release; otherwise `PUBLISH_PREVIEW_CHANGED` or `PUBLISH_SUPERSEDED`. There is no rebase.
2. Nothing is compiled. Entries are the reviewed ones, without preview Markdown; objects under `preview/` (bodies, and media of previews older than the no-copy amendment of §2) are copied to live, each digest-checked; a shared media key is not copied and is checked in place by its digest. The content release, the site release (operation kind `site_migration`) and the pair are durable before the CAS.
3. The CAS is one conditional write of `refs/live.json`, with the token of the live reference read in step 1. A 412 ends in `superseded`. An unknown outcome is resolved as in §6.6, by the identical write.
4. The deployment ordering mark is kept, or advanced by `--sequence` under the promotion rules.
5. Invalidation: all HTML plus every path of the old and the new release, and changed index targets. A failed purge can leave responses for up to five minutes. `COMPOSE_VERSION` and the response cache format do not change: composition of existing releases is the same, and ETags include the contract.

A content publication, unpublish or promotion that loses its CAS to a migration ends in `superseded`, as with a rollback.

**Going back.** Immutable contract 1 releases stay and are served with their recorded versions. A full rollback restores the old pair; a code-only rollback across contracts is `INCOMPATIBLE_HTML_CONTRACT`, and across a change of the compilation policy `AUTHORING_DEFAULT_CHANGED` or `PAGE_IMAGE_SETTING_CHANGED`. On contract 1 live content, publish and preview are `PUBLISH_CONTRACT_MIGRATION_REQUIRED`: this engine compiles only for the current contract and never relabels entries. Unpublish still works there, and keeps contract 1. Migrate again to continue.

**New sites.** `init` starts on the current contract, with no migration.

## 7. Page shell, loader and code compatibility

**Site chrome (compose/5, 2026-12-03).** A shell with `chrome` (section 3.2) gives every full page, served by the origin (live, plain preview, branch hosts), the Worker origin, website history and integration review, a `<header>` before `<main>` and a `<footer>` after it with the stored bodies of its fragment pages (content-components.md §4, site chrome), read from the content release the page itself comes from: preview content on the preview and branch hosts, the live release on live, the viewed version in history and the reviewed release in integration review. Fragment bodies are delivered as the page body is (preview media URLs, the live asset prefix); the page's `Content-Security-Policy` (`delivery.csp: strict`) allows the image CDNs of the page and its fragments. A fragment page answers 404 as a full page and is left out of indexes and sitemaps; its plain body is unchanged. With access rules, a fragment is shown only when its own route is open and no emergency restriction covers it; the read broker lets a full-page route read the body of such a fragment of that page in the live release, and nothing else. **Invalidation:** a content publication, unpublication or rollback whose changed paths include a fragment page of the old or new release, or that changes the set of fragment pages, purges all HTML (`allHtml`), besides its paths; any other publication purges its paths as before. A code release changes `chrome` only with a new code release, which purges all HTML already.

**Picture priority in site chrome.** When inserting a header or footer, drop the generated
`fetchpriority="high"` attribute from each `img` in that fragment. This includes page overrides and fragments
already live. The main body keeps its own hint, if any. No stored bytes, plain responses, release fields or
HTML contract numbers change. No publication is needed for this delivery change.

Only when a shown fragment loses a hint, include `imagePriority: "main"` in the page validator's `added` part
(§3.8). A request with the previous ETag then gets the new HTML. Other pages keep their bytes and ETags, including
pages with missing or hidden fragments. The common version stays `compose/5`. The Worker uses `v11` for mutable
routes because a cached response bypasses composition and could replay the old hint. Immutable assets keep
`v10` and downloads keep `download-v1`. On deployment or rollback, update the origin and any delivery Worker
together and purge mutable HTML from upstream caches.

**Templates (compose/3).** A page whose code release declares its template (content-components.md §13) gets `data-template="<name>"` on `<html>`, `<link rel="stylesheet" href="/code/<cd>/templates/<name>/<name>.css" data-template-css>` between the shell and component stylesheets, and `<script type="module" src="/code/<cd>/templates/<name>/<name>.js"></script>` after the shell's scripts, each only when the file exists. The registry is read for any page naming a template, with or without blocks, by the origin (live, plain preview, branch), history and integration review. Live skips the read for a page naming none. A listed registry that cannot be read answers 503 (history: unavailable), since a template page without its files looks like a working page.

**Composition.** For a live HTML request, the origin builds, from one resolved site release (section 8.2):

~~~html
<!doctype html>
<html lang="en" data-env="live" data-html-contract="1">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Questions</title>
<link rel="stylesheet" href="/code/cd_example_01/styles/styles.css">
<link rel="stylesheet" href="/code/cd_example_01/components/accordion/accordion.css" data-component-css="accordion">
<script type="module" src="/code/cd_example_01/scripts/components.js"></script>
</head>
<body>
<main>
<!-- stored body bytes for /questions, inserted unchanged -->
</main>
</body>
</html>
~~~

- `lang`, stylesheets and module scripts come from `shell.json`; `/code/<cd-id>/` is prefixed by the origin. `data-env` is `live` or `preview` from the channel; `data-html-contract` is the checked contract version. Metadata values (`title`, optional `description`) come from the content entry and are HTML-escaped. After the shell stylesheets, the origin links `/code/<cd-id>/components/<name>/<name>.css` (with `data-component-css="<name>"`) for each component in the entry's `metadata.components` that the code release's `components/components.json` declares with `"css": true`, sorted and escaped (content-components.md §11 item 6). It reads the descriptor only for pages that use components and caches it with the other immutable records, so a request adds no store read after the first one per code release. Nothing is stored for this: pages of existing code releases get the links without republishing. A code release whose loader includes this change reuses the links and tracks their load/error outcome; an older code release keeps its immutable loader, which adds a second link per component (one more request for the same stylesheet). On live these links are optional: a missing or non-JSON descriptor gives a page without them (logged once), and the loader reports the problem. The preview compatibility checks (409) read the descriptor as before and still answer 503 when it is unreadable. Only fields listed in `shell.metadata_fields` are rendered; the field set for contract 1 is fixed (section 10). *Amendment 2026-11-25:* after the description, for each name in `shell.page_fields` (in order) that the entry's `metadata.fields` has, one `<meta name="foliwake:field:<name>" content="<text>">` per text (a list field: one per item, in order), escaped. A shell without `page_fields` composes exactly as before, so `COMPOSE_VERSION` stays `compose/4`; the fields are part of the entry digest already, so a renamed source folder that changes a mapped field changes the page. Delivery services older than this amendment ignore `page_fields`, but they refuse a `site.yaml` with `head` (`503` on live pages): they are updated before a code release uses the key.

*Amendment 2026-12-05 (site head settings, page image):* for a shell with `head` (section 3.2), after the canonical link (or where it would be): `<link rel="icon" href="<code base><icon>" type="image/svg+xml|image/png">`, `<link rel="apple-touch-icon" href="<code base><appleTouchIcon>">`, and `<meta name="theme-color" content="<colour>">` (a `{light, dark}` value: one tag per scheme, with `media="(prefers-color-scheme: <scheme>)"`), each only for a key the shell has. Then, when the shell's `head` has `siteName` or `image` or the entry has `metadata.image` (content-components.md §2.2, page image): `og:type` (`website`), `og:site_name`, `og:title` and `og:description` (the entry's title and description, each only when present), and with the page's canonical address (live with `liveUrl`) `og:url` (that address) and `og:image` (the entry's image, prefixed with the asset prefix when it is an engine `/media/` URL, else the shell's `image` under the code base, made absolute against the canonical address; an SVG of the entry is passed over, as if the entry had no image); last `<meta name="twitter:card">`, `summary_large_image` with an `og:image`, else `summary`. Values are HTML-escaped. Without `head` and `metadata.image` the document is byte for byte as before, so `COMPOSE_VERSION` stays `compose/5`; a page with either adds `head: "head/1"` to its ETag validator (section 10), so an engine that composes these tags never shares a validator with one that does not, and the response cache format is `v9`. `/favicon.ico` on live and the plain preview host (not branch hosts) answers `302` to `<code base><file>` of the selected site release's code, the file being a PNG `icon`, else `appleTouchIcon`, else the SVG `icon` (`Cache-Control: public, max-age=0`, `CDN-Cache-Control: max-age=300`, the route's `Cache-Tag`); a shell without an icon answers the missing-page `404`. The route follows the access rules of its path.
- The body never contains `/code/...` URLs, so it is reusable with any compatible code release.

**Loader resolution.** `scripts/components.js` derives every URL from `import.meta.url`:

~~~js
// Illustrative only; the loader's real API is defined in content-components.md.
const codeRoot = new URL("../", import.meta.url);       // /code/cd_example_01/  (local: /)
const cssUrl   = new URL(`components/${name}/${name}.css`, codeRoot);
const jsUrl    = new URL(`components/${name}/${name}.js`, codeRoot);
const descriptorUrl = new URL("components/components.json", codeRoot);
~~~

- Never the page URL, never a `latest`/`live` alias, and never a hard-coded `/code/<id>`. The same loader file therefore works unchanged on the local server (code root `/`) and inside any release.
- **Global CSS** is linked by the shell from the same release; its relative `url()` references resolve inside that release.
- **Component CSS** is added by the loader from the descriptor-listed path inside the same root. Components with `css: false` produce no request.
- **JS relative imports** (for example `import "../../scripts/util.js"` inside `accordion.js`) resolve against the importing module's URL, so they stay inside the same release; validation (section 3.2) rejects specifiers that would escape it.
- **Page-shell metadata** is compatible because the shell and the content declare the same `html_contract`.

**Compatibility check.** An `html_contract` mismatch is rejected when a site release is created (publish, code release, either rollback). The only way to another version is the whole-site migration (§6.12), and the only way back a full rollback (§6.9). The origin repeats the check per response as a defensive assertion. On mismatch, which should be impossible for a committed release, it returns a controlled 500 and logs; it does not mix versions.

**Component check.** A new component schema (the lesson) leaves `html_contract` at 1, so the version alone cannot show that an older code release lacks it. Content publish therefore also requires that the live code release's `components/components.json` declares every name in the `metadata.components` of every selected (prepared) entry; otherwise `INCOMPATIBLE_HTML_CONTRACT` (the code promotion uses for the same rule), raised after the snapshot is rendered and before any blob, media or record is uploaded. A rebase re-checks the changed entries against the code release that is live then; at that point the first attempt's page blobs and media may already exist (immutable orphans), but no release record or reference is written. Code promotion and code rollback already check live content against the target code. Full rollbacks restore a (content, code) pair that was accepted together and are not re-checked.

Preview saving is **not** checked against the live code: a component may exist only in a branch's code until it is promoted, and preview code is chosen per branch when a page is served (§3.4.1). The preview origin refuses an incompatible pair with a protected 409: on a branch host for all preview content, and on the plain preview host (the author review view with the pinned code) for the page being served. Nothing is substituted.

**Plain body (plain HTML URLs, §3.4.4).** The body needs no code, so the plain route's checks are deliberately narrower than the page's: the site release and its content release must agree on `html_contract`, and on preview the **record** of the named code release (pinned, or a branch host's selected) must too (one record read; live publication already guaranteed code compatibility at commit, a preview may pair content with code saved earlier). A mismatch is the controlled 500. The shell, the component descriptor and the component check are not read or applied: an authenticated preview may serve the body of a page whose full page is currently 409 (renderability, not authorisation, differs).

**Page language.** The composed `<html lang>` is the entry's `metadata.lang` when present (front matter `lang`); it takes priority over the code release's `shell.json` `lang`, which remains the default for every page without its own `lang`. The local server applies the same priority over its configured default.

## 8. HTTP and CDN contract

### 8.1 Headers (proposal)

| Response | Headers | Meaning |
|---|---|---|
| Live HTML 200 | `Cache-Control: public, max-age=0`<br>`CDN-Cache-Control: max-age=300, stale-if-error=86400`<br>`ETag: "h1-…"`<br>tag header (8.4) | Browsers revalidate every navigation (cheap 304 via ETag). The CDN may reuse a copy for 300 s without contacting the origin; this bounds staleness if a purge never succeeds. During origin 5xx the CDN may serve a stale copy for up to 24 h. |
| Site move or withdrawal | `Cache-Control: no-store` | [Redirects](redirects.md) carry the site generation. |
| Live HTML and plain body 200 of a page with closed blocks ([reader-access.md](reader-access.md) §5) | `Cache-Control: private, no-store`; no `ETag`, no `CDN-Cache-Control`, no `Cache-Tag` | For every reader, guests too. Never 304. |
| Live answer of a page or plain body to a signed grant, 200 and 403 ([reader-access.md](reader-access.md) §7) | `Cache-Control: private, no-store`, `X-Foliwake-Grant-Result`; no `ETag`, no `CDN-Cache-Control`, no `Cache-Tag` | On a page without closed blocks too. Never 304. A cache in front must pass requests with `X-Foliwake-Grant`; both Varnish templates do. |
| Live HTML 404 | `Cache-Control: public, max-age=0`<br>`CDN-Cache-Control: max-age=60` | Short negative caching. Publishing a new path invalidates that URL too. |
| Origin cannot read store, uncached | `503`, `Cache-Control: no-store`, `Retry-After: 30` | Controlled error page with no code-release dependency. |
| Live sitemap 200, 304, and 404 of any other `.xml` address (§3.7) | `Cache-Control: no-store`; no `CDN-Cache-Control`, no `Cache-Tag`<br>200 and 304: `ETag: "s2-<hex>"`, `X-Site-Generation`, `nosniff`, `Content-Type: application/xml; charset=utf-8` | Decided anew for each answer. Preview and branch hosts: 404. |
| Live `/robots.txt` 200, 304 of code that has the file (§3.8) | `Cache-Control: no-store`; no `CDN-Cache-Control`, no `Cache-Tag`<br>`ETag: "r1-<hex>"`, `X-Site-Generation`, `nosniff`, `Content-Type: text/plain; charset=utf-8` | Decided anew for each answer. Without the file, and on preview and branch hosts: as any page that is not found. |
| Live query index 200, 304 (§3.7) | as live HTML 200; `Content-Type: application/json; charset=utf-8`<br>`ETag: "q1-…"` per representation (index digest, `offset`, `limit`, serializer version)<br>`X-Index-Digest` (indexes), `X-Site-Generation`, `Cache-Tag: fw:<site>:mutable,fw:<site>:p:<path hash>,fw:<site>:index:<target>`, `nosniff` | EDS sheet `{total, offset, limit, columns, data, ":type": "sheet"}`; `offset` `^[0-9]{1,9}$` (default 0), `limit` 1–1000 (default 1000); repeated or malformed → `400 no-store`; unknown parameters ignored. RFC 9110 `If-None-Match`; the object is digest-checked before a 304. |
| Index not in the selected release | as live HTML 404, with the `Cache-Tag` | Legacy releases answer this for every target. No live reference: `404 no-store`. Missing or corrupt object: `503 no-store`, `Retry-After: 30`. |
| Eligible `/code/<cd-id>/…`, `/media/…` | `Cache-Control: public, max-age=31536000, immutable` | Never changes at this URL ([RFC 8246](https://www.rfc-editor.org/rfc/rfc8246)). Requires committed-history eligibility (§2.1); object existence alone is insufficient. |
| Asset not eligible for public delivery | `404`, `Cache-Control: no-store` | Includes prepared-only media/code. No negative CDN caching; a later commit may make this same URL eligible. |
| The shape of a private key: `/private/<sha256>.<ext>`, or below `/private/derived/` with an original's hash, `<ext>` one of `jpg`, `png`, `webp`, `gif`, `avif`, `svg` | `404`, `Cache-Control: no-store`, before any read | A key of the private class ([media-catalog.md](media-catalog.md) §8) is never delivered, on any host, in any read mode. No page, query index (`.json`) or sitemap (`.xml`) has such a path; those are served under `/private/` as anywhere else. |
| Preview HTML and preview media | `Cache-Control: no-store, private`, `X-Robots-Tag: noindex` | Never stored by any cache. Access protection required whenever the server is reachable beyond loopback, including draft media. |
| Local server | `Cache-Control: no-store` | Refresh always shows working-directory state. |
| Plain body `<page>.plain.html` 200/304 (§3.4.4) | Live: as live HTML 200 (`public, max-age=0`, `CDN-Cache-Control: max-age=300, stale-if-error=86400`, `Cache-Tag: fw:<site>:mutable,fw:<site>:p:<path hash>,fw:<site>:page:<page_id>`); preview: as preview HTML. Both: `Content-Type: text/html; charset=utf-8`, `ETag: "p2-…"`, `X-Code-Release`, `X-Site-Generation`, `X-Html-Contract`, `X-Page-Id`, `Content-Language` (the entry's authored `lang` only, absent otherwise), `X-Foliwake-Blocks` (since 2026-11-19, only when the named code release's `components/components.json` has `blocks`, content-components.md §8.1: an RFC 8941 dictionary `entry="scripts/blocks.js", contract=2, prefix="demo"`; a function of `code_release`, so the ETag is unchanged; a missing or unreadable descriptor gives no header, logged once), `X-Robots-Tag: noindex`, `X-Content-Type-Options: nosniff`, `Content-Security-Policy: default-src 'none'; img-src 'self'; sandbox` (on live, an entry with `metadata.image_cdn` adds that CDN origin to `img-src`: [plain-html-urls.md](plain-html-urls.md) §1); the plain preview host adds `X-Preview-Release`; a branch host adds the branch diagnostic headers and no `X-Preview-Release` (§3.4.1) | `"p2-" + sha256(canonical {page_id, body, media, html_contract, lang, code_release, compose: "plain/2", env})` (`lang` or null, and `code_release`, because both are sent as headers and a 304 cannot remove a stored header): no generation, no Markdown provenance. `If-None-Match` follows RFC 9110 §13.1.2 (weak comparison, `*`, lists); the body is read and digest-checked before a 304, which carries the 200's headers. No title or description (no head) and no CORS. The CSP keeps the body inert when opened as a document; once a consumer inserts it into its own document, that document's rules apply. |
| Plain body 404 / 409 | Page missing: live as live HTML 404 (`CDN-Cache-Control: max-age=60`), preview `no-store, private`; `/index.plain.html` ambiguous: 409 `no-store` (preview `no-store, private`) | |


**`X-Robots-Tag` on a live page (2027-01-01, §3.8).** A composed live page whose entry has the page field
`robots: noindex` sends `X-Robots-Tag: noindex` on 200 and 304, and its `h1-` validator has the part `added` with
that header. No other page's validator changes.

**Page identity on full HTML pages (amended 2026-12-22).** A composed page 200 or 304 (live, preview and a branch
host; Docker origin and Worker alike) sends the same two identity headers as its plain body:

- `X-Page-Id`: the entry's `page_id`;
- `Content-Language`: the entry's authored `lang` (front matter `lang`) only. A page without one sends none; the
  shell's default `lang` stays in `<html lang>` and is not an authored language.

An application that passes a page through can check, on the same response, that it received exactly the page it
asked for. Both are functions of the entry, whose digest the `h1-` ETag already covers (`page_id` and `metadata`),
so no validator, `Cache-Tag` or `COMPOSE_VERSION` changes, and a 304 carries the 200's values. Neither varies by
request, so there is no `Vary`. The response cache format of mutable routes is raised to `v10` (assets keep theirs):
an entry stored before would replay a page without the two headers for up to `FRESH_MS`, and the format is part of
every key, so such an entry is never matched. A 404, a 409, a 500 and a 401 send neither: no page was served.

A closed page (§8.6.1, an access-controlled site) sends both with a valid token, on 200 and 304, with the closed
cache headers (`private, no-store`, no `Cache-Tag`); its 401 is decided before the page is read and sends neither.
So only the holder of a valid token, who may read the page itself, learns its id, as with its plain body. An open
page's id is public already: its `Cache-Tag` names it (§8.4).

Why `CDN-Cache-Control` instead of `s-maxage` with `stale-if-error`: in [RFC 9111 §5.2.2.10](https://www.rfc-editor.org/rfc/rfc9111#section-5.2.2.10), "The s-maxage directive incorporates the semantics of the proxy-revalidate response directive … for a shared cache", and §5.2.2.2 forbids reuse of a stale response until it has been revalidated. That conflicts with the outage grace that `stale-if-error` ([RFC 5861 §4](https://www.rfc-editor.org/rfc/rfc5861#section-4)) is meant to grant. [RFC 9213](https://www.rfc-editor.org/rfc/rfc9213) `CDN-Cache-Control` has Cache-Control semantics but targets CDNs only, and a CDN that honors it ignores `Cache-Control`. A cache that does not understand it falls back to `max-age=0`, which is safe (no reuse without revalidation). Per-vendor support for `CDN-Cache-Control` and `stale-if-error` is **unverified**; test Varnish with explicit configuration. `stale-while-revalidate` is omitted initially to keep the staleness bound simple. <!-- oss-scan: allow RFC 9111 section number -->

**One section of a host (amended 2026-11-17).** A site can be served on some paths of a host that another system serves (guide: migrate step by step). Three settings of the live response come from data, never from the request:

- `site.yaml` `delivery.assetPrefix` (a path whose last segment starts with `_`, such as `/news/_fw`): live pages name code at `<prefix>/code/<cd>/` (shell, import map, templates, component stylesheets) and media at `<prefix>/media/<hash>.<ext>` (each `src`, `srcset` candidate, `href` and `poster` value that is exactly an engine media URL, rewritten when the response is composed). Stored bodies, digests and plain bodies are unchanged; preview and branch hosts keep the root form. Both listeners and the Worker accept an asset URL under any such prefix as its root form, before any other check (access, emergency restrictions, the Worker's asset cache), so no setting is needed to route it. The prefix is part of the code release, so the page ETag (code release) and the code-release purge cover a change.
- **One stored copy of an asset (amended 2026-12-15).** The bytes and headers of `/code/…` and `/media/…` depend on
  neither the asset prefix nor the query string, so neither may make another copy in a shared cache:
  - Both Varnish templates drop an accepted prefix and the query string of an asset before the hash and before the
    request to the origin. They use the origin's own prefix rule, so an address the origin refuses stays refused.
    `.fwix` addresses are passed as they were sent (§8.6.8), and so are `.fwdl` and `.mp4` ones (§2.1), an `.mp4` file
    of a code release too. A BAN by the path of an
    asset takes the same form, so a prefixed path evicts the one copy.
  - An asset asked with a query string is answered as without one, except `Cache-Control: private, max-age=31536000,
    immutable` (on `206` and `304` too): the browser keeps it, a shared cache does not. The origin, the Worker and
    Varnish all say so, which covers a CDN in front of any of them. It is not refused or redirected, because a
    stylesheet or script of a code release may name a file with a query string (§3.2).
  - A prefixed address without a query string stays `public`: it is the address live pages name. The origin does not
    compare it with the site's setting, so a CDN that keys by URL stores a copy for each prefix it is asked with.
  - The asset caches of the origin and the Worker are keyed by site and store key and hold one entry for a file.
- `site.yaml` `delivery.csp: strict` (default `off`): live pages send `Content-Security-Policy` with the import map's hash (`@foliwake/release-formats/page-csp`, shared with the history view): own host only for scripts, styles, fonts and requests, images also from the entry's `image_cdn`. Off by default: a strict policy blocks every third-party script, style, font or embed a site may load today.
- The site's public address (`sites[].liveUrl`; the Worker's `LIVE_URL`): live pages link `<link rel="canonical" href="<origin><path>">`, and, for a page with an authored `lang`, its own `hreflang` alternate. The address is part of the page ETag (`canonical`), since it is not in the release. Without it the document is as compose/4 composed it, so `COMPOSE_VERSION` is unchanged; the response cache format is `v7`.

The table above is the Docker origin's contract. Delivery by a Cloudflare Worker keeps the same status codes, validators and bodies and differs where §8.6 says, including the outage grace, which it does not offer.

### 8.2 One snapshot per response; no stale pointer cache

Origin, per live HTML request:

1. GET `refs/live.json` from the store — **every request, with no in-process pointer cache** (correctness-first).
2. Resolve site, content and code release records by ID. These are immutable and may be cached in memory indefinitely by ID.
3. Look up the path, assert compatibility, read the body blob (cacheable by digest), compose, compute the ETag, and answer `If-None-Match` with 304.

Resolving once per response guarantees that each response uses one consistent (content, code) pair. It does **not** make all CDN locations switch together.

Because the origin never caches the pointer, a purge cannot be refilled from an origin-side stale pointer. One window remains: a request that read the old pointer just before the CAS and finishes just after the purge. To close it, the purger sends one invalidation immediately after commit and a **second, required** invalidation after a settle delay greater than the origin's maximum HTML request duration (proposal: origin request timeout 10 s, settle delay 15 s; to be tested, not measured). Only the second acknowledgement counts. A future pointer cache with TTL *T* would be allowed only if the settle delay exceeds *T* plus the request timeout; it is not part of the MVP.

A page and its plain body (§3.4.4) are two representations resolved separately, each from one snapshot; at a CDN they can briefly reflect different generations, as two pages can.

The store must provide read-after-write consistency for `refs/live.json`. AWS documents strong read-after-write consistency for S3 ([AWS S3 consistency](https://aws.amazon.com/s3/consistency/)); this is a required conformance test for the local candidate (section 9).

### 8.3 Three different times

| Time | Recorded by | Meaning |
|---|---|---|
| Commit time | `committed_at` in the live ref and intent | The origin serves the new release for every request that reads the pointer after this. |
| Invalidation acknowledgement | intent `invalidation` history | The purge API accepted the final purge (`acknowledged`), or no cache was configured for the commit (`not_required`: decided and stored with the intent before the CAS, recorded at commit, also by a recovering publisher; nothing was purged). It does not prove that all CDN locations have evicted the copy. |
| Observed visibility | Measurement probe | A client through the CDN saw the new ETag or generation for a URL. Measured per URL and location; never asserted from the two times above. |

**Performance targets (not measured):** for one page on the local stack, p95 ≤ 5 s measures command acceptance to confirmed commit. This replaces the historical command-to-purged target in document 05. Final invalidation acknowledgement and observed CDN visibility are measured separately; neither has a 5 s target. With the proposed 15 s settle delay, final acknowledgement cannot occur earlier than 15 s after commit, plus the final purge request time. Measured budgets for those two metrics are still to be established. A CLI may report `committed; invalidation pending` promptly, but MUST NOT report `done` or `purged` until the required final acknowledgement (§8.4).

Guarantee: after commit, the origin is immediately correct. CDN copies converge after an acknowledged purge on the CDN's own schedule. Without any purge, they converge after at most `CDN-Cache-Control: max-age` (300 s), except while the origin errors and `stale-if-error` applies.

### 8.4 Invalidation

- **Content publish/unpublish:** purge the changed, added and removed paths of the selected pages.
- **Code release, code rollback, full rollback with a different code release:** purge all HTML for the site (site tag or purge-all). No component dependency graph.
- **Both scopes in one purge** (amended 2026-11-03, fix-varnish-purge-scopes): a refresh row can carry selected paths *and* all HTML — e.g. a full rollback to a release with a different code release that also changes pages. Every purger executes both scopes: the Varnish purger validates every path first, then sends the all-HTML BAN and then one path BAN per URL. The all-HTML BAN evicts only HTML objects, so the path BANs are still required for any non-HTML response cached at those paths. If any BAN fails, the purge throws: the row is not acknowledged, no audit row is written, and the whole request (both scopes) is retried. Earlier engines sent only the all-HTML BAN for such rows while the audit recorded the paths too.
- Tags (amended 2026-11-17): every `Cache-Tag` value starts with `fw:<site>:`, so a CDN zone shared with another
  system holds no tag that system could also send. A live page, plain body or index response (200, 304 and the public
  404) carries `fw:<site>:mutable` and the path tag `fw:<site>:p:<sha256(path), 40 hex>` — the tags the Cloudflare
  purger sends and the Worker's cache stores — plus `fw:<site>:page:<page_id>` or `fw:<site>:index:<target>`. Varnish
  purges by path (`X-Cache-Path`) and does not read the header.
- **Logical paths, representations per cache profile** (plain HTML URLs, §3.4.4): the publisher records logical changed paths only (publish, unpublish, rename and rollback record old and new paths; code changes all HTML) and never learns about representations. Each cache profile maps a logical path to its representations. A body depends on its page path; `/index.plain.html` depends on both `/` and `/index` (presence or absence). Varnish (both `default.vcl` and `sites.vcl`): `vcl_backend_response` records the page path as `X-Cache-Path` of a plain response (`/index.plain.html` → `/index`; 200 and cached 404; code and media URLs untouched), and a path ban of `/` issues a second ban for `/index` (ban expressions have no OR; `sites.vcl` keeps the site clause in both); the all-HTML ban covers bodies (`text/html`). Tag-based CDNs (planned profiles): a body carries its page's dependencies — a path tag for the logical path on 200/304/404 (`/` and `/index` on `/index.plain.html`) and the site HTML tag; `page:<id>` alone is not enough (cached 404s have no page, purges are by path).
- Purges are idempotent and may run out of order: they only evict, and the origin always serves the current pointer.
- **Query indexes** (§3.7): every commit also purges the union of the old and the new release's index targets whose digest differs (changed, added, removed), as logical paths (path bans already cover every query variant). Code releases and rollbacks record all HTML **and** these paths; executing both in one request needs a purger that handles both scopes.
- **All mutable** (amended 2026-11-04): a site-scoped scope covering every response whose `Cache-Control` lacks
  `immutable` (HTML, index JSON, cached 404s, also of targets that no longer exist). Varnish marks such objects
  `X-Cache-Mutable: 1` (both templates) and bans them on `X-Ban-All-Mutable: 1` (site-scoped in the multi-site
  template); the Varnish purger sends it first, then the request's other scopes. Durable: `invalidation.all_mutable`
  on the intent, `invalidations.all_mutable` (forward-only `ALTER TABLE … DEFAULT 0`) and `purge_log.all_mutable`
  (NULL for older rows); a retry keeps the row and so the scope. The §11 recovery queues it, a redirect table that
  cannot be compared, and a sitemap that comes, goes or moves (§3.7).
  Index responses (200, 304 and 404) carry `Cache-Tag: fw:<site>:mutable,fw:<site>:p:<path
  hash>,fw:<site>:index:<target>`.
- **Worker cache (amended 2026-11-07):** see §8.6.4 for tags, the single purge and rate limits, and §8.6.5 for several caches on one site.
- The recording no-op purger still writes durable invalidation state. Commercial CDN adapters are deferred.
- **No cache configured** (amended 2026-10-21, fix-cache-refresh): a live commit made while no cache purger is configured records its invalidation as `not_required` (the purge scope stays recorded on the intent) and moves `committed → done` in the same transaction, like a preview commit. It queues no refresh rows, so nothing is ever sent to a cache configured later: a cache connected after the commit only fetches the committed release. A CLI or dashboard command reports `cacheRefresh: not_required` and does not wait for a settle delay. The recording purger is a test fixture only. Whether a purger is configured is decided per site (clarified 2026-10-26): a site of a project configuration has one only with a purge token — the variable its `cache.purgeTokenEnv` names (named but unset still counts: purges fail and stay pending), else the token file `pnpm cache:up` generated in `<stateDir>/cache/purge-token`. A shared `cache.url` alone is not a purger, so such a site's live commits are `not_required`. The admin reports the token source read-only as `SiteView.cachePurgeToken` (`variable` | `generated-file` | `none`) and warns when it is `none` while a cache is configured.
- **The cache decision is durable before the CAS** (amended 2026-10-22, review fix): with `commit_pending`, the intent stores `invalidation.cache` — the target of the cache configured for this CAS (never a credential), or `null` for no cache. Whichever publisher completes the commit — the same command, or `recover` after a crash or an unknown CAS outcome — uses this stored decision, not its own configuration:
  - `null`: `not_required`, no rows, done — also when a cache is configured by the time of recovery;
  - a target: both refresh rows are queued for that target — also when no cache is configured at recovery; they are then kept pending (below), never acknowledged or resolved without a purge;
  - absent (an intent written by an engine before this field, left at `commit_pending`/`commit_unknown`): both rows are queued with no target and treated as a real cache's refresh (below), never assumed not required.
  A rebase, or a replacement that recovery prepares, is a new CAS and gets a whole new decision (`cache` and `caches`); a resent identical CAS keeps the stored one.
- **The §11 recovery purge is owed to the caches configured at recovery** (amended 2026-10-22 and 2026-12-29):
  `recovery_purge` covers committed releases this database cannot explain (fresh, lost or restored database, or another
  publisher's database). Whether they were published with a cache is unknown, so it is never `not_required`.
  - With a cache configured, the intent stores `invalidation.cache` (and `invalidation.caches`, §8.6.5) as a
    publication does, and the rows name their cache, with the phases of that cache.
  - With none, it stores no decision: both purge-all phases are queued with no target and kept pending
    (`operation recover --wait` reports them at once, exit 3). They run later as rows with no target do
    (below). An app subscriber alone is not a cache.
  - The final acknowledgement completes the operation. The intent with `reconciled_through` and its rows commit in one
    transaction, so a repeated `recover` neither reconciles again nor duplicates them.
  - It explains those releases while it waits, and afterwards only when every cache acknowledged its final phase with
    the all-mutable scope. A purge of HTML alone, as older engines recorded it, or one whose final row was skipped does
    not: the next `recover` queues a new one.
  - An ordinary publication's stored `null` (no cache) is unaffected.
- **Refresh rows record their cache target** (`varnish <endpoint>`, never a credential). When the configuration changes:
  - rows recorded for a cache are kept while no cache is configured: never acknowledged without a purge, reported by `site status`/`recover` as kept, and run once a cache is configured again — also when its address changed (the same site's pages are purged on the cache configured now);
  - a site that names `cache.purgeTokenEnv` whose variable is not set still has a configured cache: its purges fail with that reason and stay pending (retried durably), never silently skipped;
  - rows recorded for the recording purger (target `recording`, a test fixture) are resolved as `not_required` (the operation becomes `done`) when a publisher with another purger, or none, processes them; they are never sent to a cache;
  - rows with no target — written before targets existed, or queued for a legacy intent without a stored decision — are always treated as a real cache's refresh: kept pending while no cache is configured, purged once (each row with its own paths) by a configured cache. Legacy `purge_log` rows carry no operation, so a recording-purger entry close in time to an operation is not evidence that the operation had no cache; no legacy row is resolved as `not_required` (amended 2026-10-22, review fix; an extra purge is preferred over a stale page).
- **Audit:** every acknowledged purge, by any purger, writes one `purge_log` row in the same transaction as the acknowledgement: site, paths and/or all-HTML (every scope that was purged), phase, operation, refresh row, purger kind and target (never the token). Failed attempts write none; they are recorded on the refresh row (`attempts`, `last_error`).
- **State migration, forward-only** (amended): the engine applies it when it opens the database. It adds `invalidations.target` and the `purge_log` audit columns with `ALTER TABLE`, NULL for existing rows, and it introduces the refresh-row state `not_required` and the optional intent field `invalidation.cache` (JSON; absent in older intents). It is idempotent and rewrites no existing row; legacy pending rows and legacy intents are handled when they are next processed, as described above (treated as a real cache's refresh). An older engine is not supported on a migrated database. It opens one without error, but it treats held and `not_required`-era rows with the old semantics, writes no audit, and rejects (`invalidations row is malformed`) the refresh rows of an operation resolved as `not_required`. Back up before upgrading, and go back only by restoring that backup (quickstart §9).

### 8.5 Outage

- Worker delivery has no outage grace: §8.6.3.
- Store unreachable: cached HTML may be served within the configured `stale-if-error` grace where the CDN supports it. Uncached paths return the controlled 503. The local slice has no CDN and offers no grace.
- Immutable code/media are served from CDN cache while cached. Availability during an outage is not promised for uncached URLs.
- Plain bodies (§3.4.4) follow the HTML rules above, including the `stale-if-error` grace.
- **Rolling out plain URLs and plain/2 on an existing cache:** [plain-html-urls.md](plain-html-urls.md) §2.

### 8.6 Delivery by a Cloudflare Worker (amended 2026-11-07; §8.6.7 2026-11-16; §8.6.8 2026-12-15; §8.6.9 2026-12-16)

`packages/worker-origin` runs the same origin in a Cloudflare Worker, reading the store through a read broker Worker. Status at this amendment: built and run on a test Worker with a test bucket only. No production site is delivered this way. Nothing here changes a Docker origin or a site that does not name it in configuration.
One exception since 2026-12-13: §8.6.2 applies to the Docker origin's live and preview listeners too.

#### 8.6.1 Headers

A Worker's cache lookup and access checks run in the Worker, so no cache outside it may keep a mutable response.

| Response | Headers | Meaning |
|---|---|---|
| Open path, live HTML, index, 404 (a sitemap: §3.7) | `Cache-Control: public, max-age=0, must-revalidate`; no `CDN-Cache-Control`; `X-Cache: HIT` on a hit | A browser revalidates every time. The copy in the Worker's cache is internal, with its own lifetime. |
| Closed path, with a valid token | `Cache-Control: private, no-store`, `X-Robots-Tag: noindex`; no `CDN-Cache-Control`, no `Cache-Tag`; also on 304; a page keeps `X-Page-Id` and `Content-Language` (§8.1) | Stored only inside the Worker, under the same check for every hit. |
| Closed path, no valid token | `401`, `Cache-Control: no-store`, `WWW-Authenticate: Bearer` | A hit on a closed entry checks the token before answering, with no store read. |
| Eligible `/code/…`, `/media/…` | As §8.1, plus `Accept-Ranges: bytes` (not for a data format without ranges, §2.1) | Immutable. |

#### 8.6.2 HEAD, Range and streaming

Eligible code and media are streamed from the store and never held whole in memory. An indexed file over 8 MiB has its
own rule, §8.6.8, in place of what this section says of GET, HEAD, Range, `If-None-Match` and caching:

- **GET.** Bytes pass through as they arrive, counted and hashed. `Content-Length` is the object's size, and the ETag names the hash. A store that sends other bytes or another number of them fails the response.
- **What a failed check can do.** The status, the headers and all but the last chunk have already gone, and **bytes already sent cannot be recalled**. The newest chunk is held back until the next one arrives and the last until the whole file is proved, so the response never completes: the reader sees a failed transfer, not a finished file. A browser reports the load as failed and does not keep it, but a partly drawn image, or a player or application that used the bytes as they arrived, has used them. If the check fails before anything went, as it can for a file of one chunk, the runtime answers a bare `500`, `no-store`, in place of the 200. The failure is logged with the key. The same request fails again until the object is repaired.
- **The cache copy.** It comes from a read of its own, so a slow reader cannot make the Worker hold bytes for the cache, and a first miss therefore costs two store reads. That read has its own size and is counted and hashed on its own. It is held whole until proved and only then stored, so a truncated or corrupted object never enters the cache: [the Cache API](https://developers.cloudflare.com/workers/runtime-apis/cache/) does not say what `cache.put` does with a stream that fails, and on the test Worker on 2026-11-07 it stored a stream that closed early, under a `Content-Length` it did not reach. At most four copies at once per isolate, holding at most 16 MiB together. A file that does not fit is not copied this time, and a file over 16 MiB is never cached: each of its requests reads the store, and it does not keep working while the store is down.
- **HEAD.** Reads the object's size from the store, no bytes. Nothing is hashed: the ETag is the hash in the media file's name or in the code release record. A HEAD stores nothing in the cache.
- **A file over the ceiling.** Refused as §8.6.6 says, for GET, HEAD and Range alike. With a ceiling set, which on a Worker is always, a GET asks the store for the object's size first: one more store request on every miss, which reads no bytes.
- **`If-None-Match`.** A match answers 304 after the eligibility proof, with no read of the object.
- **`Range`.** A data file whose format takes no ranges (`.geojson`, `.csv`, `.json`, `.txt`, §2.1 registry v2 amendment) ignores `Range` and answers the whole 200 without `Accept-Ranges`, from the cache too. Every other asset: one range, `bytes=a-b`, `bytes=a-` or `bytes=-n`, answers `206` with `Content-Range`, read from the store and never stored or answered from the cache. A range is held to its length, but its bytes are **not** hashed: the hash on record is of the whole file, so a corrupted object can reach a reader that asks by range. A range beyond the end answers `416` with `Content-Range: bytes */<size>` and `no-store`. Any other form, several ranges included, is ignored and the whole file sent ([RFC 9110 §14.2](https://www.rfc-editor.org/rfc/rfc9110#section-14.2)). `If-Range` with any value but this file's ETag sends the whole file. HEAD ignores `Range`.

Pages, plain bodies, indexes and sitemaps ignore `Range` and answer the whole 200. Their bodies are read whole on a miss, because a page is composed and a body is digest-checked before any 200 or 304 (§3.4.4), including for HEAD. A hit from the cache is streamed.

**The Docker origin, live and preview (amended 2026-12-13).** The listeners of `foliwake server` and
`foliwake serve` stream code and media from the site's store as this section says, on both channels, with these
differences:

- No ceiling and no cache copy: a Docker origin sets no `readLimits` and has no response cache of its own. A GET is one
  store read and a HEAD one head. One more head is asked when a bucket's `416` does not name the size, or its whole
  `200` comes without `Content-Length`; a read whose length the head cannot tell either, or a `206` that is not the
  range asked for or whose `Content-Range` and `Content-Length` disagree, is refused (`503`).
- A failed check after the headers went closes the connection: Node has no bare `500` to fall back on, so the reader
  sees a broken transfer. A range is held to the length the store gave it: more bytes or fewer break it the same way.
- A `206` carries the file's immutable `Cache-Control`, as on the Worker: the bytes behind a hash URL never change, so
  a browser or a cache outside the origin may keep the part. Its bytes were counted, not hashed.
- On preview, every asset response, `206` and `416` included, carries the preview headers of §8.1 (`Cache-Control:
  no-store, private`, `X-Robots-Tag: noindex`).
- A whole GET answers what it answered before, the same status, body and headers, plus `Accept-Ranges: bytes` (none
  for a data format without ranges, §2.1). Two
  things differ in how: bytes that do not match the file's hash now fail the transfer as above, where the origin used to
  send them with their own hash as the ETag; and a matching `If-None-Match` answers `304` with no read.
- The range unit is case-insensitive, and a range is passed to the store in one normalized form; a last byte before the
  first is not a range, and the whole file is sent.
- A store that cannot stream (no `head` or `getStream`) is read whole and `Range` is ignored, as before. Every store the
  engine opens streams. A local folder store (`file://`) reads the whole object for a stream or a range and checks it
  against its SHA-256 (SQLite reads a value only whole); an S3-compatible store reads only the range.
- Behind Varnish (`foliwake server` with its cache, `cache:up`), Varnish drops `Range` from a cacheable fetch, fetches
  the whole file, which the origin checks as above, and answers ranges and `If-Range` from its copy. A request that
  Varnish passes (credentials, cookies, an unknown host, every `.fwix`, `.fwdl` and `.mp4` address) reaches the origin
  with its `Range`, and the origin's `206` is not stored. A passed `Range` that is not one range is answered as the
  origin decides.

`foliwake dev` answers one range of a data file whose format takes ranges (registry v2 amendment, §2.1) the same way,
with `Cache-Control: no-store` and the SHA-256 of the file as its ETag, and a matching `If-None-Match` with `304`.
Its image variants ignore `Range`. An indexed file over 8 MiB is sent in parts only (§8.6.8).

#### 8.6.3 Freshness: the 5-minute bound, and no outage grace

The Worker's cache is the publish-then-purge model with an absolute bound:

- A hit needs no store read. Keys name the site, the route and the relevant query, not the release.
- Each mutable entry holds `freshUntil`, set to 5 minutes from a moment before the request read the live pointer. Every hit rejects an expired entry, and storing an entry again does not extend it. So **a request sees content older than the current release for at most 5 minutes after a commit**, even if every purge fails, and even if a request that read the old pointer stores its response after the commit.
- An entry that a publication overtook while being stored is removed by the request that stored it, after reading the pointer again. This can be interrupted; the guarantee is `freshUntil`.
- Access rules changes reach a warm cache by purge, or within the same bound. Emergency denies are checked before any lookup.

**There is no outage grace.** The 24-hour `stale-if-error` of §8.1 does not apply: `CDN-Cache-Control` is not sent, and the Cache API does not implement it. With the store unreachable, entries within their 5 minutes keep working and immutable assets keep working while cached. Everything else answers an uncacheable `503`, `Retry-After: 30`.

The bound covers copies in the Worker's cache only, not what a browser or Next already holds.

#### 8.6.4 Purge

A refresh of a Cloudflare cache is one purge per commit, with no settle delay: the bound above replaces what the second phase guards against. It stays in the durable queue of §8.4, with the same rules: a failure keeps its row pending and is never reported as delivered; only an acknowledged purge moves the operation to `done`; an acknowledgement does not prove eviction (§8.3).

- **Tags.** Every mutable entry carries `fw:<site>:mutable` and a tag per logical path, on 200 and 404: a page and its `.plain.html` share one, and `/index.plain.html` carries both `/` and `/index`. Paths purge their tags. All HTML and all mutable purge the mutable tag, and so do more than 100 paths in one purge, the most one request holds. So **a purge is always one request**: a retry repeats it whole, with no later batch left unreached, and one acknowledgement discharges the row. Evicting more than was asked costs little, because those entries expire within the 5 minutes of §8.6.3. Assets carry no tag and are not evicted.
- **Rate limit.** Per token, by `cache.plan`, Cloudflare's documented [limits for purge by tag](https://developers.cloudflare.com/cache/how-to/purge-cache/), 100 tags per request:

  | Plan | Requests | Burst |
  |---|---|---|
  | `free` (default) | 5 per minute | 25 |
  | `pro` | 5 per second | 25 |
  | `business` | 10 per second | 50 |
  | `enterprise` | 50 per second | 500 |

  A wait of up to 10 s happens in place. A longer one goes back to the queue with its row, as does an answer with `Retry-After`, and the row is not tried again sooner. Other processes on the same account are not counted, and a `429` they cause is handled as a failure.
- **Retry.** The admin runs the queue of each site that names Cloudflare every 30 s, for as long as it runs. Without an admin, `operation recover --wait` runs it.
- **Visibility.** `site status` lists what each cache is owed, with attempts and last error (`pendingByCache`). The dashboard's delivery notice shows pending refreshes and the last error. A refresh pending over 5 minutes is logged by the admin as `[cache] ALERT`, again every 30 minutes. Nothing is sent outside the log.

#### 8.6.5 Several caches on one site: the reserve

`cache.providers` lists a site's caches:

```json
"cache": { "providers": [
  { "provider": "varnish", "purgeTokenEnv": "SITE_PURGE_TOKEN" },
  { "provider": "cloudflare", "zoneIdEnv": "CF_ZONE_ID", "purgeTokenEnv": "CF_PURGE_TOKEN", "plan": "pro" }
] }
```

After a switch to the Worker, Varnish keeps running as a reserve in case the Worker fails. A reserve that misses purges would serve stale pages when it is needed, so while it is the reserve both are purged on every publication.

- Before the CAS the intent stores `invalidation.caches`, each cache's target, and `invalidation.cache` naming them together. Whichever publisher completes the commit queues rows from that decision. A recovery purge names every cache configured at recovery; one queued while none was configured has no decision.
- Each cache has its own rows. Varnish keeps its two phases and settle delay (§8.2). Cloudflare keeps its single purge.
- A row is discharged by its own cache only. A failure keeps that cache's row pending, and the other cache's row is discharged. The operation stays `invalidation_pending` until the last final row is acknowledged, and each acknowledgement writes its own `purge_log` row.
- A listed cache whose settings are missing fails its purges and stays pending. It never means "no cache".
- A row owed to a kind of cache that is no longer configured waits, as in §8.4. Before removing a provider, drain its rows.
- **State migration, forward-only.** Several caches need `invalidations` without `UNIQUE (operation_id, phase)`, which SQLite can only drop by copying the table, keeping row ids. It runs once, when a publisher first opens with several caches, and adds a unique index on operation, phase and target. A site with one cache is not migrated. An older engine is not supported on a migrated database: back up first, and go back by restoring.

#### 8.6.6 Bounds of a small runtime

A Worker isolate has 128 MiB, shared by all its requests, and going over ends them all. These limits make one request fail instead (`readLimits`, `WORKER_READ_LIMITS`). Only the Worker sets them.

| Limit | Value | When reached |
|---|---|---|
| Largest object read whole | 12 MiB | `503 no-store`, before any of it is read; logged with its size |
| Parsed records kept | 32 MiB of heap | Oldest evicted: another store read |
| Bodies kept | 8 MiB | As above |
| Indexes and sitemaps kept | 8 MiB of heap | As above |
| Cache copies held until proved | 16 MiB, at most 4 | Not copied: another store read on the next request. Over 16 MiB, never cached |
| Eligibility evidence | 4 MiB of heap, held to it at the end of each request | Dropped and proved again. Over it a walk still checks every release it reads, and keeps nothing of them (amended 2026-12-13) |
| Releases read by one history walk | 100 | `503 no-store`, never `404`, when the walk has not reached the end of the chain; logged. The next request goes on below what was kept (amended 2026-12-13) |
| Places of walks kept | 1,000 for media, 1,000 for code, and 1,000 in the read broker; about 0.6 MiB each (estimated) | The one used longest ago is forgotten: the next request for that asset starts at the newest release, or below what the evidence keeps (added 2026-12-28) |
| Largest code or media file delivered (`maxAssetBytes`) | 100 MiB, set by `MAX_ASSET_BYTES` in the Worker's configuration | `503 no-store`, before any of it is read; logged with its key and size |

Eligibility looks in the current release first, so the usual asset request walks no history. A walk stops at the release that proves the asset. A code file's proof reads no content release, and of all the code releases it passes it reads only the one asked for: the walk keeps their ids, not their file names. A negative answer is never kept. A burst of misses reads a record or body once per isolate. A history that loops answers 503, in every mode.

**Three outcomes of a walk (amended 2026-12-13).** With limits, a walk for a media key or a live code release ends
in one of three ways, and only one of them answers `404`:

- **Proved**: a release on the chain lists the key or names the code release. Served after the remaining checks.
- **Absent**: every release from the current reference to the end of the chain was checked, by this walk or by
  evidence kept from an earlier one that no request dropped meanwhile. `404 no-store`, as §2.1 says.
- **Incomplete**: anything else — the walk read its 100 releases before the end, evidence it relied on was dropped
  while it walked, or (as before) a record could not be read or the history loops. `503 no-store` with
  `Retry-After`, logged with its reason. Never cached, and never recorded as a negative.

A walk keeps what it learned within the evidence budget: each release it read and passed, with its parent (the
release that proves the key keeps its evidence, not its parent, and a later walk reads it again). The next walk
passes those releases without reading them and goes on below, so a history longer than 100 releases is checked in
batches of 100, one per request, and a key that only an older release lists is served after a `503` or more,
never answered `404`. A release whose evidence is not kept (over the budget) is still checked for the key asked
for; it is only checked again by the next walk. Only a walk that kept every release on its path records the path
as fully known. Evidence over the budget is still dropped at the end of a request. A proof stops the walk at the
release that lists the key; an absence needs the whole chain checked.

**The place of a walk (added 2026-12-28).** So that a dropped budget puts no walk back to its start, a walk that
stopped also keeps, for the key it was asked for, how far it looked: the release it began at and the one to go on
from. Releases never change, so nothing makes that wrong, and it is never an answer by itself. It takes the same few
bytes whatever the releases list, and is not dropped with the evidence. A later request for the same key therefore
goes on below the one before it, and a key in batch *n* (or an absence) is answered by request *n*, also when no batch
fits 4 MiB. A proof keeps its release as the place too, so that proving it again takes one release beside the newest.
Two things put a walk back: a new isolate starts from nothing, and of more than 1,000 keys asked for in turn the
oldest place is forgotten. Delivery by Docker sets no limits: its walk
reads the whole chain, and has no such outcome.

**CPU time and the asset ceiling.** Delivery by a Worker requires Workers Paid. Its CPU allowance, `limits.cpu_ms`, is set in the Worker's configuration. By [Cloudflare's limits](https://developers.cloudflare.com/workers/platform/limits/#cpu-time) a request has 10 ms of CPU on Workers Free, and on Paid 30 seconds by default and up to 5 minutes. Hashing is what costs: about 18 ms of CPU per MiB read, which is **one measurement**, of one 4.7 MiB trial on the test Worker, not a rate to rely on. At that rate a file of 100 MiB costs about 1.8 s, and one small enough to cache costs twice its share on its first miss.

The ceiling is checked after the eligibility proof, so an ineligible file answers its `404`, and an emergency-denied path its `403`, whatever its size. The size comes from the store's head, or from the answer to a range, whose stream is cancelled unread. A range on a file over the ceiling is refused, a range beyond its end included. The refusal is the same `503` as an object too large to read whole, so it carries that response's `Retry-After`, though the same request fails again until the ceiling is raised. It is never cached. A matching `If-None-Match` still answers `304`, with no read: the reader already holds the file. An entry kept in the cache before the ceiling was lowered is not answered. Without `readLimits` there is no ceiling, and a Docker origin sets none.

**The content release record is the limit on a site's size.** A miss loads the whole record. Measured at about 670 bytes per entry, in Node: 200,000 entries is 128 MiB of JSON and 557 MiB at the peak of a read, which cannot fit. The 12 MiB limit is about 18,800 pages, 52 MiB at the peak. A larger site answers 503 on every miss here until a record can be read in parts. Delivery by Docker has no such limit.

#### 8.6.7 Service tokens (amended 2026-11-16)

A closed path (§8.6.1) opens with `Authorization: Bearer <JWT>` from an application server. The token proves which server asks and for which path of which site, not who the end user is: the application checks its users before it signs.

- **Signing.** `@foliwake/server` signs one token per origin request when the endpoint's `auth` is `{"type": "service-token", "issuer", "kid", "privateKeyEnv"}` (`foliwake.remote.json` version 2). ES256, protected header `alg`, `kid`, `typ: JWT`; claims `iss`, `aud: site:<site>`, `iat`, `exp = iat + 60`, and `path`. The private key, a JWK, is read from the named variable at each request; a token is never cached, reused or logged.
- **`path` is the exact request path**, as sent on the wire: dot segments resolved and characters percent-encoded as a URL does, without the query. A token for `/lessons/a` does not open `/lessons/a.plain.html`; one for `/lessons/query-index.json` opens it with any `?offset`/`limit`. HEAD and GET of a path share a token's meaning.
- **Checking.** Delivery and broker check the same way (`@foliwake/origin/service-token`): ES256 only, a listed `kid`, `iss` = `TOKEN_ISSUER`, `aud` = `site:<SITE>`, `iat`, `exp` and `path` present, `exp - iat` ≤ 120 s, `iat` not in the future, 5 s of clock skew. Anything else is the 401 of §8.6.1.
- **Keys.** `TOKEN_PUBLIC_JWK` holds a JWK Set `{"keys": [...]}`, 1–10 ES256 public keys, each with its own `kid`; one JWK, the form before this amendment, is still read as a set of one. A private key, a duplicate `kid` or another curve is refused when the Worker loads. Rotation: add the new key to both Workers, switch the signer, remove the old key.
- **Not a grant.** A service token says nothing about closed blocks. The signed grant that does ([reader-access.md](reader-access.md)
  §7) has the audience `reader:live:<site>` and a header of its own, and opens no path.

#### 8.6.8 Files sent in parts only (added 2026-12-15)

**The rule.** An indexed file (`.fwix`) of more than 8 MiB (8,388,608 bytes) is delivered by ranges only: a GET gets
one range with both ends given, of at most 2 MiB (2,097,152 bytes), and never the whole file. The limit of the format
is `rangesOnlyAbove` in `DATA_FILE_FORMATS`, the longest range is `LONGEST_RANGE_BYTES`
(`@foliwake/release-formats/data-files`). Both are fixed: no setting changes them, and no other format has the rule.

| Request for such a file | Answer |
|---|---|
| `Range: bytes=a-b`, at most 2 MiB | `206` with exactly those bytes, cut at the end of the file |
| no `Range`; an open end (`a-`), a suffix (`-n`), several ranges, any other form, or a longer range | `403`, one line of text |
| `If-Range` with any value but this file's ETag | `403`, never the whole file |
| a range of an allowed form and length that starts at or past the end | `416`, `Content-Range: bytes */<size>` |
| `HEAD`, whatever its `Range` | `200` with the size in `Content-Length`, no body |
| `If-None-Match` that matches, on a `HEAD` or a range that would be a `206` | `304`; a refusal or a `416` stands |
| a range for which the store names the whole file, another part or another length | `503`; the store's answer is cancelled before any header is sent |
| a range for which the store names the right part, and its body then has fewer or more bytes | the response is aborted, see below |

- **Every answer is `Cache-Control: no-store`**, the `206` too (`no-store, private` on preview): a cache may join
  parts that share an ETag and then send the whole file itself. A visitor's browser therefore keeps nothing of the
  file between page loads.
- **One decision.** `decideRangesOnly` (`@foliwake/origin/server`) takes the request, the ETag and the size, and
  decides for live, preview, branch previews, files of older previews and `foliwake dev`. Both ends and the length
  are judged as they were sent, before the end of the file cuts them.
- **A store's wrong answer.** What the store says of its answer (the range, its length, the whole size) is checked
  before any header is sent, and a wrong one is a `503`. A body can break that promise only after the `206` has begun:
  as for every streamed file (§8.6.2), its bytes are counted as they pass, the newest are held back, and when there are
  fewer or more than promised the connection ends with an error. The reader never gets as many bytes as
  `Content-Length` named, so it sees a broken response and never a complete wrong one. Parts are not collected in
  memory first.
- **Order.** Emergency denies, then eligibility (a file that no release lists is the same `404`, which says nothing of
  its size), then the size, then the decision; only then at most one read, of the span that is answered. No response
  cache is asked or filled for such a file, so a whole copy that was cached earlier answers nobody. An origin asks the
  store for the size once for each file and keeps it (for the last 2,000 files of a site): the key names the bytes.
  `foliwake dev` knows the size of a local file at once but its ETag only after it checked and hashed the file. It
  refuses unread whatever is refused for any ETag: every GET without one closed range of at most 2 MiB, an `If-Range`
  that is no ETag of such a file, and a range past the end without `If-Range`. So a damaged file answers these with
  `403` or `416`. Every other request waits for the check, which answers `404` for a damaged file.
- **Smaller files.** An indexed file of at most 8 MiB is delivered as §8.6.2 says, whole, by any range and immutable.
  Only its size is asked first, so a cached copy is used after the eligibility proof and not before it.
- **An origin whose store cannot stream** answers a part with `503` and refuses the rest as above. One that cannot even
  tell a size sends no indexed file (`503`).
- **Varnish.** Both templates pass every `.fwix` address to the origin before the hash, with an asset prefix or a query
  string too, so the origin sees the range as it was sent and nothing is looked up or stored. This holds for small
  indexed files as well: Varnish cannot tell the size.
- **A Worker** uses the same origin code, and its own asset cache leaves every `.fwix` to it, so a whole large file is
  not sent there either. Its ceiling (§8.6.6) still comes first: every part of a file over `MAX_ASSET_BYTES` is a
  `503`. This is tested with the Worker's limits and cache module in Node, not yet on a deployed Worker.
- **Views that hold a whole file in memory**, the history viewer and the review route of the integration server, answer
  `403` for such a file. The history's availability check hashes it as it streams.
- **Slices (§8.6.9)** change nothing of this section: an origin that offers them answers the file's own address as
  above, with one more header on the `206` and on the `200` of a `HEAD`.
- **Not site delivery:** the signed-in download of the files API (`files-api.md`, `foliwake asset fetch`) sends the
  whole file to whoever has `files.read`.

**What it does not do.** It stops a download in one go, by accident or out of habit. It does not protect the data:
anyone who may read the page can read every range and put the file together. How many requests one address may make is
the gateway's to limit (the proxy or CDN in front of Foliwake); the engine counts none.

#### 8.6.9 Slices of a large indexed file (added 2026-12-16, off by default)

A file that is sent in parts only (§8.6.8) is read from the store again for every visitor, because no cache may keep a
range of it. With slices on, the live listener of `foliwake server` also serves the same bytes cut into pieces of
16,384 bytes, each at an address of its own that browsers and caches may keep:

`/media/<sha256>.fwix/slice/16k/<n>.bin`, and the same under an asset prefix (§8.1).

**The setting.** `FOLIWAKE_SLICES=16k` turns slices on for every live site of a `foliwake server`. Unset, the default,
there is no such route and no offer: the address is that of a page that does not exist, as before this section. Any
other value stops the start. `foliwake serve` and the Worker do not read the setting. Previews, branch previews, the
website history and `foliwake dev` never have slices. `startOrigin` and `startSitesOrigin` take the same as the live
option `slices`.

**The address** has one spelling. `16k` is a literal and the only size. `<n>` is decimal without leading zeros, at
most twelve digits. Slice `n` is bytes `n × 16384` to `(n + 1) × 16384 − 1` of the file; the last one ends with the
file and may be shorter. The expression is `SLICE_ADDRESS_PATTERN` (`@foliwake/origin/asset-urls`).

| Request, with slices on | Answer |
|---|---|
| `GET` of a slice the file has | `200` with its bytes |
| `HEAD` of it | the same status and headers, no body |
| `If-None-Match: *` | `304`, with the `Cache-Control` of the `200` |
| `If-Match` with anything but `*` | `412` |
| `<n>` past the end; a file of at most 8 MiB, which is sent whole; a file no release lists | `404` |
| any other address below `/media/<name>.fwix/`: another spelling, another size, a query string | `404` |
| an emergency restriction on the slice's path or on the file's | `403` |
| the store fails in any way, or its answer does not prove what is needed (below) | `503`, `Retry-After: 30` |

- **Headers of a `200`:** `Content-Type: application/octet-stream`, `Content-Length`, `X-Content-Type-Options: nosniff`
  and `Cache-Control: public, max-age=31536000, immutable, no-transform`. Every `403`, `404`, `405`, `412` and `503` is
  `no-store`.
- **No `ETag` and no `Last-Modified`.** A slice is not hashed, so a validator could only renew a wrong copy. The other
  conditions therefore change nothing: `If-Match: *`, `If-None-Match` with tags and the two dates
  ([RFC 9110 §13.1](https://www.rfc-editor.org/rfc/rfc9110#section-13.1)). `Range` is ignored.
- **The offer.** With slices on, the `206` and the `200` of a `HEAD` at the file's own address (§8.6.8) carry
  `X-Foliwake-Slices: 16k`. They are `no-store`, so the offer always comes from the server that answers now. A reader
  that does not see it, or does not know its value, uses ranges.
- **One store read for each `200`, `304` and `412`, for a `HEAD` too.** It asks for exactly the slice. The store must
  name that range, the same size of the file and the length, and the body must end with exactly that many bytes
  before any header is sent.
- **What proves a size.** The size an origin asks for once comes from the object's metadata and may be wrong. It is
  enough to try a read, which then confirms or contradicts it. It is not enough for a `404`: before each one the
  origin asks for one byte at the start of the slice, and the total that the answer states decides, as a whole number
  of bytes, none or more. A `206` states the total, and the request is decided again with it; a refusal proves the
  total that it names itself. A total that the S3 adapter had to ask for by a `HEAD` after a `416` without one proves
  nothing (`totalFrom` of the store's answer tells the two apart), and the answer is `503`.
- **What is remembered.** The remembered size also decides at the file's own address whether it is sent whole, so an
  object that was cut short for a while must not leave its size behind. This route remembers a size only once
  the store has opened exactly the slice and named that size, which is then over 8 MiB. When finding the size or
  reading the slice fails, or the file has no such slice, a size that was remembered is forgotten, and the next
  request asks again.
- **Order.** The emergency restrictions, the form of the address, eligibility (§2.1), the size, the read, the
  conditions. No response cache of the origin is asked or filled.
- **Cost.** After the first request for a file, which asks for its size, a slice is one ranged `GET` of the bucket. A
  local folder store (`file://`) reads and checks the stored chunk of 4 MiB that holds the slice, or the whole file when
  it was stored in one piece.

**Wrong bytes.** What §8.6.2 says of a range holds for a slice: its bytes are counted, not hashed. The difference is
that caches keep it. If a store once returns wrong bytes of the right length, a copy of them may outlive the repair of
the object. A year is the normal freshness of a copy and no deadline: a cache may drop it earlier, freshen it by a
`HEAD` ([RFC 9111 §4.3.5](https://www.rfc-editor.org/rfc/rfc9111#section-4.3.5)) or serve it stale. An ordinary `GET`
of an expired copy fetches the bytes again.

**Varnish.** Slices are kept in a storage of their own, so that reading through a large file pushes no page out of a
Varnish that was started as the rule below says.
`FOLIWAKE_CACHE_SLICE_STORAGE=<name>` names it: the name that the Varnish in front was started with, such as `slices`
in `varnishd … -s slices=malloc,256M`. Unset, the default, the configuration that `foliwake server` writes is to the
byte what it was before this section. `renderVcl` and `renderSitesVcl` take the same as `sliceStorage`. With it, both
templates:

- name a storage for every object they keep: slices go to the named one and everything else to `s0`, which is what
  Varnish calls the first storage without a name (`-s malloc,256M`). Otherwise Varnish would use both in turn. The
  memory is additional, and the sites of a server share it;
- keep a `200` at a slice address and nothing else there. An address below an indexed file that is no slice, by its
  spelling or by a query string, is passed and never looked up. An asset prefix is dropped as for any asset (§8.1);
- put `X-Cache-Slices: <name>` on every answer to a slice address, whatever its status, with the name of the storage;
- take a `BAN` with `X-Ban-File: /media/<sha256>.fwix`, in exactly this form, and the site's purge token. It removes the
  slices of that file of that site. The engine itself never sends it.

Requests with a cookie or an `Authorization` header are passed, as everywhere, so a site whose pages set cookies gets no
slice from Varnish. An `If-None-Match: *` is answered with the `200` when Varnish holds the slice.

**The rule of the start.** A Varnish with a slice storage is started with rules that name it, never with others; start
it new, with an empty cache. Under other rules Varnish uses both storages in turn, so pages get among the slices. A
reload of the right rules moves nothing: those pages stay there and can be pushed out by slices. The promise that a
slice pushes no page out therefore holds for a Varnish that was started by this rule, and for no other.

For an operator who runs Varnish by hand:

1. Leave `FOLIWAKE_SLICES` unset. Set `FOLIWAKE_CACHE_SLICE_STORAGE=slices`, set `FOLIWAKE_CACHE_VCL_OUTPUT` to a file
   that does not exist yet, such as `/varnish/slices.vcl` beside the present `/varnish/default.vcl`, and restart the
   server.
2. Wait until that file exists. It is complete as soon as it does.
3. Stop Varnish and start it new with that file and both storages, the one of the pages without a name:
   `varnishd … -f /varnish/slices.vcl -s malloc,256M -s slices=malloc,256M`. From now on reload that file when it
   changes.
4. Ask for `/media/<64 zeros>.fwix/slice/16k/0.bin` through Varnish at the live host of a site. The answer must be a
   `404` with `X-Cache-Slices: slices`.
5. Set `FOLIWAKE_SLICES=16k` and restart the server.

The server writes one file. Between steps 1 and 3 the running Varnish keeps the rules it has, and a site created in that
time is passed uncached. To go back, unset `FOLIWAKE_SLICES` and restart the server. Then unset
`FOLIWAKE_CACHE_SLICE_STORAGE`, name another file that does not exist yet, restart the server, and start Varnish new
with that file and without the slice storage.

**What the mark proves.** The rules that answer are slice rules, they keep slices in the storage of that name, and this
Varnish has such a storage, because it loads no rules that name a missing one. It does not prove that Varnish was
started with them, nor that they are the newest: when a later reload fails, the rules before it go on, with their mark.
Whether a reload worked is told by `varnishreload`.

`foliwake server` refuses to start with `FOLIWAKE_SLICES` and `FOLIWAKE_CACHE_VCL_OUTPUT` set and no storage named; it
cannot check more than that. A cache that someone else configured in front of the server is not checked.

**After wrong bytes** repair the object, then ban the file. A fetch that began before the repair may still store old
bytes after the ban, so ban once more a little later; no guarantee is given about such late fetches. Browsers and other
caches are not reached.

### 8.7 App subscribers (amended 2026-11-18)

An application that embeds a site's pages and caches them itself (`@foliwake/next`) is told, by a signed POST,
that the caches in front of the origin now serve a new live generation.

#### 8.7.1 Order: two locks

1. **Engine.** An app is a member of the site's purger set (`{"provider": "app"}` in `cache.providers`) with refresh
   rows of its own: one `final` row per commit, due after `settleDelayMs` when the site has a cache (at once when it
   has none: the origin always serves the current pointer, §8.2). The row runs only once no other `final` row of its
   operation is pending (`Purger.after: 'caches'`); until then it is due again with the earliest such row, no attempt
   counted. The operation is `done` only after the app's row is acknowledged too. A row for `app <id>` is only ever
   run by that app (`memberFor` matches by kind: an app, Cloudflare, other caches).
2. **App.** The generation guard of `@foliwake/next` keeps a re-read below the announced generation for 15 s only.

#### 8.7.2 Request

`POST <url>`, `Content-Type: application/json`, `Foliwake-Event: delivery.settled` (or `ping`), `Foliwake-Delivery:
<uuid>` (new per attempt), `Foliwake-Signature: t=<unix s>,v1=<hex HMAC-SHA256(secret, "<t>.<body>")>`. Body:
`{version: 1, event, site, generation, release, codeRelease, operation: {id, kind}, pages?, all, verified, sentAt}`.

- `pages`: the logical paths of the refresh, only when there are at most 100 (the Worker purge's limit); otherwise,
  and for all HTML or all mutable, `all: true` without `pages`. Paths are a hint; correctness rests on `generation`.
- `operation.kind`: the operation kind, `init` for the first commit, `engine_update` from `data refresh-caches`
  (generation 0: not read there).
- Answers: 2xx acknowledges; anything else, a redirect (never followed), a timeout (10 s) or a refused address fails the
  row and it is retried with the refresh backoff (≤ 60 s). 401/403 and 410 get their own reasons.
- The admin keeps the queue of a site with an app running (`needsRefreshRunner`), `[cache] ALERT` after 5 minutes. A
  row is never acknowledged unsent, also when older than a day.

#### 8.7.3 The cache check

With Varnish listed, the engine reads a sample back through `cache.url` with `Host` = the site's first live host before
the POST, and sends the hook only when each sampled object carries `X-Site-Generation` ≥ the announced generation
(and, for all HTML at that generation, the announced `X-Code-Release`); `verified: true`. A stale answer fails the row
(`cache still serves generation G at <path>`). A BAN is a rule over object headers, so one object per class it tells
apart is enough: a page, its `.plain.html`, an index file; at most 8 paths, path purges of small publications in full.
Without Varnish (Cloudflare or a Worker alone) there is nothing the server can read back: `verified: false`, and the
Worker's `FRESH_MS` bound plus the app's guard apply. One Varnish only (`cache.url`).

#### 8.7.4 Several rows at once

When an app's row runs, the other runnable rows of the same app (due, their caches acknowledged) are sent with it as
one hook: the newest generation, the union of paths (over 100: `all`), `all` if any is. All of them are acknowledged
together; a row whose caches are still owed is left for a later hook. The app treats repeats and out-of-order hooks
as harmless (its floor is the maximum generation; `init` resets it).

#### 8.7.5 Configuration and addresses

`{"provider": "app", "id": "shop-app", "url": "https://…", "secretEnv": "SITE__APP_HOOK_SECRET"}`; several apps
per site are allowed, each with its own `id` (default: the URL's host). Refresh rows and logs name `app <id>`, never
the URL or the secret. The secret is resolved through the CredentialProvider when the hook is sent (`foliwake credential set`).
The URL must be `https:`, without user info, and its host must be, and resolve only to, public unicast addresses —
classified by the same filter as a source's approved fetch (loopback, private, CGNAT, link-local, multicast, reserved,
documentation and benchmarking ranges, and every IPv6 form that embeds one: IPv4-mapped, IPv4-compatible, NAT64, 6to4,
site-local, are refused). It is checked when the site entry is read and before every POST; the POST connects only to
the addresses that check resolved (the name is not resolved again, so a second, different answer is never used).
`FOLIWAKE_HOOKS_ALLOW_PRIVATE=1` (the operator, for the whole server) allows `http:` and loopback or private addresses:
a self-hosted app on `http://app:3000`, or local development on `http://localhost:3000`, which needs it too.
Link-local and cloud metadata addresses are refused even then. A failed hook's row error names the app, the status and
a fixed reason; it never holds the app's reply, nor the address a name resolved to (an organisation reads it).
`cache.url` (the Varnish the engine purges and reads back) is the installation's setting: the top level of the
server's configuration, `FOLIWAKE_CACHE_URL` or the dashboard's installation settings, and may name a loopback or
private address (a Varnish on the same host). A site entry has no `cache.url`, so an organisation cannot set it.

## 9. Candidate local store and required conditional-write tests

**Candidate: SeaweedFS** (Apache-2.0; [github.com/seaweedfs/seaweedfs](https://github.com/seaweedfs/seaweedfs)). The project's wiki page [S3 Conditional Operations](https://github.com/seaweedfs/seaweedfs/wiki/S3-Conditional-Operations) states that `If-None-Match: *` and `If-Match` are supported on PUT, that "the conditional check and the write are atomic — cluster-wide", and that at most one concurrent PUT succeeds with the rest receiving 412. These are **project claims, unverified by Foliwake** (the conformance tests C1–C8 verify them for 4.48); the page states no minimum version. MinIO is not chosen because of its maintenance status (see the research note). **This is a candidate, not a compatibility claim.** The first draft of this contract ran no container, account or experiment.

Reference semantics come from AWS ([S3 conditional writes](https://docs.aws.amazon.com/AmazonS3/latest/userguide/conditional-writes.html)): `If-None-Match: *` fails with 412 if the key exists; `If-Match` fails with 412 on ETag mismatch and with 404 if the key is absent; concurrent conditional writes let the first to finish succeed; 409 can occur with concurrent deletes, and PutObject may be retried after 409.

Capabilities the implementation must establish against the pinned store version before multi-step publication is enabled:

| # | Capability | Pass condition |
|---|---|---|
| C1 | Create-only | `PUT If-None-Match: *` on an existing key → 412, object unchanged. N concurrent create-only PUTs → exactly one 200. |
| C2 | Pointer CAS | `PUT If-Match: <current token>` → 200 with a new token; with a stale token → 412, object unchanged; N concurrent PUTs with the same token → exactly one 200. |
| C3 | Missing pointer | `If-Match` on an absent key does not create it (404 or 412). The first reference is created with C1. |
| C4 | Headers are enforced, not ignored | A store that ignores a conditional header and returns 200 fails the suite; publication refuses to run. |
| C5 | Read-after-write | After a 200, a GET from another client returns the new body and token. |
| C6 | Ambiguous outcome | With an injected timeout or reset after the request is sent, recovery per section 6.6 reaches the correct state; resending an identical CAS after an applied write yields 412, not a second apply. Also record 409/5xx behavior. |
| C7 | Retried create-only | A retry after an ambiguous create-only PUT that gets 412 is resolved by read-back digest comparison. |
| C8 | Token opacity | Tokens are compared only for equality with what the store returned; multipart or encryption settings that alter ETag form do not affect correctness. |

If C1–C5 do not pass, the adapter reports the store as unsupported for publication. It does not silently degrade to unconditional writes.

**`head` (no-copy amendment, 2026-12-13).** An optional member of the store port
(`packages/versioned-repository/src/store/types.ts`): an object's size and content type without its bytes (S3
`HEAD`; the filesystem store's row; the memory store). The publisher skips the upload of a shared media key whose
stored size equals the bytes' size (§2). A store without `head` gets no such shortcut: it uploads create-only and
reads back, as before. The shared conformance suite (`test/store/conformance.js`) checks `head` on every store it
runs against.

**`putStreamCreateOnly` (streaming put amendment, 2026-12-13, file-layer slice 4b).** An optional member of the
store port: `putStreamCreateOnly(key, body, { bytes, sha256, contentType })` writes one object from a
`ReadableStream`, create-only. Every built-in store has it (memory, filesystem, a local bucket, a prefixed view, S3).

| Point | Rule |
|---|---|
| Memory | the store reads `body` with backpressure and never holds the whole of it (the memory store excepted: it is the storage) |
| Size and hash | a body shorter or longer than `bytes`, or whose SHA-256 is not `sha256`, fails the call (`unavailable`), nothing stored |
| Visibility | the key becomes visible only after the whole body is stored; a refused, failed or cancelled body leaves no object; an `ambiguous` failure (the answer lost after the whole body was sent, or a failed COMMIT) may have stored it: the caller writes again with a new stream, which answers `exists` |
| Create-only | an existing key answers `exists` and the body is cancelled (an S3 store answers after it received the body, so the body may be read to its end); nothing is overwritten |
| Result | `created` or `exists`; anything else throws, and the caller may call again with a new stream |
| Missing member | the publisher reads the file whole into memory, up to 100 MiB, as before; a larger file is refused (`PUBLISH_DATA_LIMIT`) |

How each store holds to it: the body passes through one guard (`stream-body.ts`) that counts and hashes it and holds
back its last piece until the caller's stream has ended with the declared size and SHA-256, so no store ever receives
a complete body other than the declared one. The filesystem store keeps a body of up to 4 MiB in its row (as
`putCreateOnly` does) and a larger one as checked 4 MiB chunks written before the object's row (`filesystem-chunks.ts`);
the first such body adds two tables to its database (schema 2), and an older engine refuses to open it. The S3 adapter
sends one `PutObject` with `Content-Length`, `If-None-Match: *` and the SHA-256 as signed payload hash (the headers
`putCreateOnly` sends, which the capability probe C1 checks), plus `x-amz-checksum-sha256` where the store checks
that header: decided once per store configuration and process by one probe `PUT` under `_probe/` whose checksum names
other bytes (refused with `BadDigest` or a checksum-mismatch code: the store checks; stored: it does not, and the probe
object is deleted again; anything else: the header is not sent). Only the body is streamed, over `node:http(s)`
(Node's `fetch` read a streamed request body ahead of the socket); a 200 counts only once the whole body was written,
and a 200 before that is a broken store (`unsupported`, the next operation probes again), never `created`. Its
timeout restarts while body bytes flow; a 429 is sent again, with a new stream, by the caller (`putImmutableStream`)
as the store's own throttling settings allow. SeaweedFS 4.48 checks the checksum header and not the payload hash
(`test/store/s3-stream-put.test.js`); AWS S3, R2 and MinIO are **[unconfirmed]** (the R2 suite runs the same
contract tests, `test/store/stream-put-conformance.js`; it needs credentials). The guard holds every store to the
declared bytes either way.
Preview and publish stream every data file from the pinned copy through it (`src/publish/upload-files.ts`);
the multipart path of large uploads is slice 4c.

**Probe policy (amended 2026-10-24, speed work package W1 — proposed, pending review; previously: a full probe before every preview and publication).** The fast probe of C1–C5 (`src/store/capabilities.ts`, 19 requests) runs before a preview or publication unless the same process already holds a **successful** probe of the **exact same effective store configuration** that is still valid (`src/store/capability-cache.ts`, `ensureStoreCapabilities()`; used by `openSitePublisher` and the legacy single-site `openStore`). The 10-minute default below is **proposed, pending review**. **Deploy sessions (2026-11-12):** within one `code deploy` (`withCapabilitySession()`, `capability-session.ts`), the first successful probe of a configuration is granted to the rest of that deploy for at most 30 minutes from its start, whatever the TTL; an invalidation revokes it, and nothing outside that deploy (a later manual release, an independent recovery) uses it.

*9.1 Cache key.* An entry is keyed by a SHA-256 over a random 32-byte salt (generated once per process, never written anywhere) followed by the JSON array of these fields of the S3 adapter (`createS3Store` computes it; nothing else is read):

| Field | Value used | Note |
|---|---|---|
| endpoint | the configured URL with trailing `/` removed, otherwise byte-exact | `http://X` and `http://x` are different keys (conservative) |
| bucket | exact name | |
| region | configured value, default `us-east-1` | |
| access key ID | exact value | part of the credential generation |
| secret access key | exact value | part of the credential generation |
| request timeout | `timeoutMs`, default 10000 | |
| throttling | `throttleRetries` (default 5), `throttleDelayMs` (default 200) | |
| transport | `null` for the global `fetch`; otherwise a per-process ID of the injected function | tests, abortable wrappers: different functions never share |

There is no separate generation counter: the **credential generation is the credential values themselves**. Rotating the secret (even under the same key ID) or the key ID yields a different key; reloading a configuration with identical values maps to the same entry. Not in the key, and why:
- *Prefix.* The S3 adapter has none; a prefixed store (`createPrefixedStore`) carries no identity and is probed every time.
- *Path style.* This adapter always sends path-style requests; it is not configurable.
- *Adapter kind.* Only the S3 adapter sets an identity. Memory and custom stores are probed every time.
- *Session tokens.* Not supported by the adapter.
- *Site ID or storage target name.* Two sites with byte-identical store settings share one result, because they address the same store with the same credentials.
- *Probe parameters.* Fixed defaults.

The key, the salt and the credential values are never logged, persisted, reported or included in timing reports.

*9.2 Invalidation triggers.* An answer seen by any store object with the same key drops the cached success (and the claim of a probe running at that moment). These answers show the store or its configuration is not what the probe saw:

| Answer | Where | Why it invalidates |
|---|---|---|
| 400 | any object request | the request shape or signature is rejected: the configuration no longer matches the store |
| 401, 403 | any object request | credentials revoked or expired, or a policy changed; the next probe must not rely on writes it can no longer make |
| 405 | any object request | the method is not allowed: a different backend or a gateway in front |
| 501 | any object request | the store does not implement a request the contract needs (C1–C5) |
| `NoSuchBucket` (any status) | GET, CAS | the bucket was deleted or the endpoint now points elsewhere |
| bucket HEAD other than 200 (any status, including 5xx) | the bucket check before every operation | the bucket is not reachable as probed. This is deliberately conservative: a transient 5xx here costs one extra probe |
| 200 without an ETag | GET, create-only, CAS | tokens are the basis of CAS (C2/C8); a store that stops sending them breaks the contract |
| create-only "exists" for an object that then cannot be read | `putImmutable` | create-only semantics are not what C1 established |
| a failed explicit storage-write check | dashboard check (`src/admin/checks.ts`) | an explicit validation failed for this configuration |

These answers do **not** invalidate:

| Answer | Why not |
|---|---|
| 412 on create-only or CAS | the ordinary "exists" / "lost race" outcome, which the probe itself requires (C1/C2); invalidating on it would re-probe after every concurrent publication |
| 404 `NoSuchKey` on a GET, or 404 on a CAS of a missing key | the ordinary "missing" outcome (C3) |
| 429, retried or exhausted | throttling: the request was not applied, and it says nothing about conditional semantics; R2 answers it routinely to concurrent writes on one key |
| 5xx on a read | the read was not applied (`unavailable`); transient |
| 409 or 5xx on a write | the outcome is unknown (`ambiguous`) and is resolved by the caller's recovery (§6.6), not by re-probing |
| transport errors (refused, reset, DNS) and request timeouts | transient; no answer from the store at all |
| one object's integrity error (other bytes under an immutable key) | an object-level fact, already a hard failure of that operation; it says nothing about conditional semantics |
| a dashboard check that stops before its probe (unreachable bucket, bucket bound to another site) | no probe ran. The bucket HEAD of the next real operation applies the bucket rule above |

*9.3 Situations that always probe.*
- **Cold process.** A new process probes on first use, unless a success of the same configuration and engine build was recorded in the site's state directory within the TTL below (F4, 2026-11-21, `src/store/persisted-capabilities.ts`: `cache/store-capabilities.json` holds an HMAC of the configuration under the state directory's own random key, never a credential, and the time of the probe; a failed or rejected probe removes it). That record is consulted at most once per process and configuration; after it the in-process cache and its invalidations decide.
- **TTL expiry.** `FOLIWAKE_CAPABILITY_CACHE_TTL_MS` (default 10 min — proposed, pending review; at most 1 h). A result reaching exactly its lifetime has expired. `0` disables reuse and probes before every operation as before W1.
- **Configuration or credential change.** Any field of §9.1 changes, and so does the key.
- **Explicit validation.** The dashboard's storage-write check always runs its own probe and never uses or refreshes the cache. `ensureStoreCapabilities({ force: true })` re-probes and replaces a cached result; no user-facing command calls it yet.
- **Invalidation.** §9.2.
- **Concurrent first use.** One probe is shared (single flight). All concurrent first callers wait for that real probe; none gets an answer that was not probed.
- **Probe failure or rejection.** It is never cached. Every waiter gets the failure, and the next caller probes again.
- **Eviction.** More than 64 configurations in one process (least recently used first).
- **Stores without an identity.** Memory, prefixed and custom stores are always probed.

*9.4 What can go undetected during the lifetime, and what still protects correctness.* Before W1, a probe ran seconds before each operation's CAS, so the window was the duration of one operation. Now it is up to the lifetime (10 min by default). No probe can detect a change that happens between the probe and the write, before or after W1. The cases:

| Change during the lifetime | Detected? | What still protects | Consequence if unprotected |
|---|---|---|---|
| The store stops enforcing `If-Match` (CAS accepted with any token) | not by the cache. A single publisher sees no error | The state lease serialises operations of one state directory. Live-change and expected-preview checks re-read refs before the CAS. Concurrent writers from **other** state directories or hosts are no longer excluded | a concurrent publication from elsewhere could overwrite the ref (last writer wins): a newer live or preview release silently replaced. Unprotected for multi-writer setups |
| The store stops enforcing `If-None-Match` (create-only overwrites) | not by the cache | Immutable keys are content-addressed or random IDs, so an overwrite normally writes the same bytes. Read-first SHA-256 checks catch other bytes where an operation reads the key | an immutable object could be replaced with other bytes. The next operation that reads and verifies it fails with an integrity error; one that does not read it keeps serving the replaced bytes. Partly unprotected |
| CAS exclusivity breaks only under concurrency (two same-token CAS both succeed, C2), serial semantics fine | not by the cache, nor reliably by a probe | the state lease within one state directory | two concurrent writers from different state directories could both "win"; one change is lost. Unprotected (as before W1, between probes) |
| The store becomes overly strict (412 for everything) | yes, as failures | every CAS and create-only fails closed. The operation reports a conflict or failure; nothing is committed | operations fail visibly; no data risk |
| Bucket policy or lifecycle change that still answers 200 (e.g. objects expire, public read added) | no (the probe tests neither) | SHA-256 verification of every object an operation reuses (§2) detects deleted or changed objects it touches | objects not touched by an operation may disappear or become public unnoticed. Not a probe matter: unprotected before W1 too |
| A different backend behind the same endpoint, bucket and credentials | partly: `NoSuchBucket`, 4xx, 501 or missing ETags invalidate | Missing refs or records fail reads closed (missing or integrity errors) | if the new backend answers normally but lacks conditional semantics, the first two rows apply |
| Degraded but not erroring store (slow, stale reads, eventual read-after-write, C5) | no | A stale ref read leads to a CAS with a stale token: 412, fail closed or rebase. Stale object reads fail SHA-256 verification | slower operations; possible spurious conflicts or integrity failures. No silent commit of wrong state where the CAS is enforced |
| Credentials downgraded (e.g. read-only) | yes (403 on the first write invalidates) | the operation fails before its commit, and the next one probes and refuses | one failed operation |

This is the trade-off the amendment accepts and asks reviewers to approve. Every publication still makes its real conditional writes (create-only uploads, provenance records, the ref CAS, §6), ambiguous outcomes are still resolved as in §6.6, and a failed probe still refuses publication. Setting `FOLIWAKE_CAPABILITY_CACHE_TTL_MS=0` restores the previous per-operation probe.

*9.5 Tests.*
- `test/store/capability-cache.test.js`: reuse, single flight, isolation, expiry and TTL bounds, broken semantics fail closed and are never cached, rejection, mid-probe invalidation, no identity, bound.
- `test/store/capability-invalidation.test.js`: every row of §9.2 in both tables, and every situation of §9.3.
- `test/drupal-editor/capability-reuse.test.js`: end to end, across integration commands.

## 10. Interface to content-components.md

Assumptions this contract makes about Worker A's document. They were checked against its current draft (§8.1, §11), but the coordinator should still reconcile them; neither author edits the other's file.

| # | Assumption | Used in |
|---|---|---|
| I1 | Content generation outputs, per page, `{htmlContract, id, path, title, description, source, components, media[], body}`. Publish maps it to a content entry: `page_id` ← `id`, key ← `path`, `metadata` ← `{title, description, components}`, `source_digest` ← digest of the pinned source snapshot. The generator's `source` (a content-root-relative file path) is not stored in the live entry; `source_digest` is. The body is a fragment placed **inside** `<main>` and contains no code URL, script, stylesheet or environment marker. | 3.1, 5, 7 |
| I2 | The browser selects components only by `data-component="<name>"` and named fields by `data-field="<name>"`; these attributes appear in the stored body unchanged. | 7 |
| I3 | The component asset descriptor is `components/components.json` with shape `{htmlContract, components: {name: {css, js}}}`. It is owned by content-components.md and copied verbatim into each code release. Its `htmlContract` must equal the code release `html_contract`. | 3.2, 7 |
| I4 | The loader at `scripts/components.js` resolves the descriptor, component CSS and component JS from `new URL('../', import.meta.url)`. It never uses the page URL, a `latest` alias or a global variable. | 6.11, 7 |
| I5 | The page shell is code-owned: doctype, `<html lang data-env data-html-contract>`, charset, viewport, escaped title/description, `<codeBase>styles/styles.css`, module script `<codeBase>scripts/components.js`, body inside `<main>`. The shell also links the stylesheets of the components the page uses that the descriptor declares with `"css": true` (section 7); a loader that includes this change reuses them. The local server shell sets `data-env="local"` (Worker A §11 item 3); the origin only emits `data-env="live"` or `"preview"`, so preview may show visible errors as Worker A suggests. Locally `<codeBase>` is `/`; published, it is `/code/<cd-id>/`. | 3.2, 7 |
| I6 | HTML contract version `2` (root `<div data-component>`; version `1` had `<section data-component>`) covers body placement, the `data-component`/`data-field` attributes, the metadata fields and the root attributes. Media URLs are produced by an injected `mediaUrl()` mapping: Worker A's local form is `/media/<path>`; publication renders with the published form `/media/<hex>.<ext>` (section 2), and the body digest covers the mapped body. | 2, 3.1, 5 |
| I7 | Component JS and CSS use only relative imports and `url()` references within the code root. | 3.2 |
| I8 | **Decided (coordinator):** code releases are served under `/code/`. The final reserved prefix list, shared with Worker A's path validation, is `/media`, `/components`, `/scripts`, `/styles`, `/_dev`, `/code`, `/_preview`, `/references`, `/editor`. Protected preview routes use `/_preview/` (or a separate protected listener). | 2, 8.1 |

## 11. What survives without SQLite

SQLite holds workflow state only: intents, rebase/attempt counters, invalidation queue and operator audit data. The origin never reads it.

| Data | Source of truth | If SQLite is lost |
|---|---|---|
| Current live and preview selection | `refs/*.json` | Unaffected; origin keeps serving. |
| Release history (who replaced what, rollbacks) | `site-releases/` parent chain from the live ref | Reconstructable by walking parents; operation kind, ID and pages are in each record. |
| Content and code artifacts | immutable store objects | Unaffected. |
| Public media/code eligibility | committed site-release parent chain and its content/code records (§2.1) | Reconstructable without SQLite; prepared-only objects remain private. |
| In-flight uncommitted intents | SQLite only | Lost. Live is unchanged; the author re-requests. Orphans remain harmless. |
| `commit_pending` whose CAS applied | live ref `operation` field | The commit is visible in storage; no recovery needed. Only its invalidation status is lost. |
| Pending invalidations | SQLite only | Lost. Recovery rule: on startup without trustworthy state, enqueue one purge-all operation (all HTML **and all mutable**, §8.4, so index JSON, sitemaps and cached 404s are evicted too) using the required immediate and delayed invalidations (§8.2–8.4); only the final acknowledgement completes it. It is kept pending while no cache is configured, never resolved as not required (§8.4). |
| Operator identity, request timestamps beyond the record fields | SQLite only | Needs backup. |
| Markdown sources and drafts | working directory (owner's files/Git) | Never reconstructable from releases; HTML bodies are not source. Needs the owner's own backup; drafts are rediscovered by rescanning the working directory. |
| Store contents | the store | Needs a store backup; Foliwake cannot rebuild published history from sources alone. |

Recommendation: back up SQLite and the store's bucket; treat a SQLite restore as possibly stale and run the startup reconciliation (open intents → section 6.6; invalidations → purge all HTML).

## 12. Unresolved questions (with recommendations)

1. **Media takedown.** Published media stays reachable after unpublish (no GC). Recommend accepting this for the MVP, documenting it, and adding an explicit operator-only media removal later.
2. **Code releases from uncommitted files — resolved.** Capture release inputs from a pinned clean Git revision; record the full SHA as `source_revision` on the operation/site release, not in the content-derived code record (§3.2). Local release does not require the commit to be pushed. Local development may use uncommitted files; no dirty-release mode is approved.
3. **Settle delay and origin timeout values** (10 s / 15 s) are placeholders. Recommend measuring and keeping the two-purge rule regardless.
4. **HTML header values** (300 s CDN TTL, 24 h stale-if-error, 60 s 404). Recommend keeping them as configurable defaults and verifying CDN-Cache-Control/stale-if-error behavior in the Varnish setup.
5. **Compressed variants and strong ETags.** If the origin compresses, each encoding needs a distinct ETag (for example, a suffix). Recommend leaving compression to the CDN/proxy initially and deciding this later.
6. **Path changes for an existing `page_id`.** Moving a page removes the old path. To keep that address
   working, publish an explicit [redirect](redirects.md) with the move.
7. **Preview access mechanism.** Recommend loopback-only with no auth by default and a required shared secret over TLS for any non-loopback bind.
8. **Reserved prefixes** (I8): **resolved by the coordinator.** `/code/` is confirmed, and the shared reserved list is `/media`, `/components`, `/scripts`, `/styles`, `/_dev`, `/code`, `/_preview`, `/references`, `/editor`.
