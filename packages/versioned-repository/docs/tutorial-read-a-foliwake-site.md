# Tutorial: read a Foliwake site from its store

This tutorial reads a site that Foliwake published, using only this package: the live reference, the chain of published versions, and the HTML of a page. It works on any `Store`: S3-compatible, filesystem or memory.

The runnable version is [`examples/read-site-history.mjs`](../examples/read-site-history.mjs). It first writes a tiny three-version site into a temporary filesystem store, so it has something to read, and then does what this page describes.

## How a site is laid out

Foliwake writes a few kinds of objects. The keys are fixed by the Foliwake record format (`./foliwake-records`).

| Object | Key | Mutable? |
|---|---|---|
| Live reference | `refs/live.json` (preview: `refs/preview.json`) | yes: the only object that changes, always by a conditional write |
| Site release (one published version) | `site-releases/<sr_…>.json` | no |
| Content release (the pages of a version) | `content-releases/<cr_…>.json` | no, content-addressed |
| Page HTML | `blobs/sha256/<hex>` | no, content-addressed |
| Code release (frontend files) | `code-releases/<cd_…>.json` | no |

Preview keys follow these rules, and the reader's `channel` argument applies them:
- **With a `preview/` prefix:** site releases, content releases, page bodies and Markdown sources (`preview/site-releases/…`, `preview/content-releases/…`, `preview/blobs/sha256/…`, `preview/markdown/sha256/…`). For a preview page body, read `'preview/' + blobKey(entry.body)`: `blobKey` itself has no prefix.
- **Media:** `entry.media` already holds each complete key, so use it as is. Preview and live share
  `media/<sha256>.<ext>`; previews written before that shared key list `preview/media/<sha256>.<ext>`.
- **The preview ref** is `refs/preview.json`. It has no prefix; it is a different file name.
- **Code releases and code files** (`code-releases/…`, `code/<cd>/…`) are **shared** by both channels and never prefixed.

A site release names its content release, its code release and its `parent`, the version it replaced. Walking `refs/live.json` → `site_release` → `parent` → … gives the committed live history, newest first.

## 1. Create a reader

```js
import { createRawReader } from '@foliwake/versioned-repository/foliwake-records';

const reader = createRawReader(store); // any Store; the reader keeps no state
```

The reader **only fetches**:
- **Requests.** Every call is exactly one `GET`.
- **No cache.** It caches nothing. If you read the same immutable record often, keep your own cache: refs change, so never cache them.
- **No validation.** It does not check shapes, sites or digests, and does not translate errors. Those decisions are yours.

## 2. Read the live reference

```js
const ref = await reader.readRefRecord('live');
if (ref.status === 'missing') { /* nothing published yet */ }
if (ref.status === 'invalid-json') throw ref.error; // the original SyntaxError from JSON.parse
const head = ref.value; // { site, channel, generation, site_release, operation, committed_at }
```

Each record read returns one of three outcomes:

| `status` | Fields | Meaning |
|---|---|---|
| `missing` | `key` | no object at that key |
| `ok` | `key`, `value` (parsed JSON, any type, `null` included), `body`, `token`, `contentType` | the object, parsed |
| `invalid-json` | `key`, `error` (the original `SyntaxError`), `body`, `token`, `contentType` | the bytes are not JSON |

A store failure throws `StoreError`, unchanged. An `ok` value is whatever JSON was stored, so check its shape before you trust it. `trustRecord` is only a type assertion; see the package README.

## 3. Walk the published history

```js
const chain = [];
for (let id = head.site_release; id; ) {
  const got = await reader.readSiteReleaseRecord('live', id);
  if (got.status !== 'ok') throw new Error(`site release ${id}: ${got.status}`);
  chain.push(got.value);
  id = got.value.parent;
}
```

Guard against cycles if the data is untrusted, as Foliwake's own history does, and decide what a missing or corrupt old release means for your application. Foliwake's history, for example, still shows the newer versions and reports the gap.

## 4. Read a page

```js
import { blobKey } from '@foliwake/versioned-repository/foliwake-records';

const content = await reader.readContentReleaseRecord('live', chain[0].content_release);
const entry = content.value.entries['/'];           // keys of `entries` are URL paths
const html = await reader.readObjectRaw(blobKey(entry.body));
if (html.status === 'ok') console.log(html.body.toString('utf8'));
```

`readObjectRaw` returns the store's `GetResult` exactly as received: `{ status: 'ok', body, token, contentType }` or `{ status: 'missing' }`. It never parses. Use it for HTML, media, Markdown and code files.

## Where Foliwake uses this

Foliwake's own published-history view (`SiteHistory`) reads through this reader since R3 P5. The other engine readers follow, one per change (R3 P6).

What each of them does with missing, malformed or foreign records is recorded in the repository's reader behaviour matrix. That keeps the behaviour visible and unchanged while the reads move into the library.

The generic repository API (trees, commits, named references) is a later design (G1), not this reader.
