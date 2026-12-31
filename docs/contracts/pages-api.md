# Pages API

The Pages screen of a site with hundreds or thousands of pages reads them a part at a time, over the plain tRPC
HTTP API under `/api/rpc/` (as every core procedure): one folder of the tree, one page of a flat list, or a search.
A publication names folders instead of every page ID, and the server resolves them. The generated `core-contract/`
types describe the wire shapes; this page says what they mean.

## Releases, counts and the `expect` guard

Every answer names the `preview` and `live` site releases it was read from. A client sends that `preview` back
as `expect.preview` when it publishes, and as `preview` on later reads: a read with `preview` is refused with
`conflict` / `PREVIEW_CHANGED` when the preview is another one now. Counts, tree, list, search and the resolved
publication all come from the same pages, so they agree.

A page's status follows the release view (`GET /api/sites/:id/release`):

| `status` | Meaning | `publishable` |
| --- | --- | --- |
| `new` | In the preview, not on live | yes |
| `changed` | Live renders it otherwise | yes |
| `moved` | Live has it at another path (`livePath`) | yes |
| `same` | Live renders it the same way | no |
| `live-only` | On live, not in the preview (publishing does not remove it) | no |

While new code waits in the preview (`preview_update: migration` with code live does not run), a page differs from
live by its path and by what it is made from: its source digest, and its bindings digest (the collection versions, the
catalog pictures and the values it took). So a page whose text, collection data or pictures a publication would
change is never `same`. The release view says the same.

`edited` is true when the page's source changed in the selected snapshot after the preview was built: the edit
was fetched (a sync, a push) and a new preview would show it. Edits not fetched yet are `sources.pending`'s.
`editsKnown` is false when this cannot be told (the preview's snapshots are not recorded in this state database,
or a snapshot cannot be read); `edited` is then false everywhere. Working-folder sources have no snapshots.

`dataUpdated` is true when what the page shows from collections changed since its preview: an entity it shows, or a
`ref` target of one, changed or was removed in the tables of the selected snapshots
([structured-content.md](structured-content.md) §6.6, §6.9). A new preview would show the new values. A page whose
uses record the store no longer has is marked too. `dataKnown` is false when this cannot be told (the preview's code
or a record cannot be read); `dataUpdated` is then false everywhere, and that answer is not kept: the next request
tries again. It is true too when a picture of the media catalog on the page, or an alt text the page took from it, is
another now ([media-catalog.md](media-catalog.md) §7.5), on any site; `dataKnown` is false when the catalog cannot be
read. The catalog is read only for a preview that shows its pictures. Nor is an answer told while a collection could
not be derived (its pages are marked): a table that fails for a while may be restored with no new release or selection.
The tables are read from exactly the selected snapshots the answer is kept for. The admin shows the
mark only; the filter and the folder count are the API's. A site without the setting `collections` marks
nothing for collections. The answers are kept per preview, live, state of the media catalog and selected snapshots: an edit of a working folder's table shows
after the next preview or selection.

`shared` is `header` or `footer` for a page the site's chrome uses as a shared part. Such a page has no address of
its own: its `links` open a preview page that shows it (the home page when it does), and live only when that page
is live. `links` never carry a credential; they are null when the site has no address for that channel.

## Folders

Folders are path segments: `/lessons/ge/signs/ru` is in `/lessons/ge/signs`. A page whose path is also the folder
of other pages is that folder's own page; its `folder` is its own path and it is listed first in it. Every page has
a `folder`, so a client files any page without asking for its parents.

A folder summary counts the pages beneath it at every depth: `pages`, `toPublish` (publishable), `notLive`
(status `new`), `edited` and `dataUpdated`, and what it holds directly (`children.folders`, `children.pages`). A folder with one
subfolder and no pages of its own (`children: { folders: 1, pages: 0 }`) is a single-child chain a client may fold.
Paths are `/` (the whole site) or a page path without a trailing slash.

## `pages.tree` (query)

```json
{ "site": "lessons", "path": "/lessons/ge", "preview": "sr_…", "cursor": "…", "limit": 100 }
```

Answers the folder's summary (`folder`), all its subfolders with their summaries (`folders`, sorted by path), a page
of its pages (`pages`, its own page first, then by path; `limit` 1–500, default 100) and `cursor` (null: no more).
`preview` and `cursor` are optional. An unknown folder, or a page path that is no folder, is `not_found` /
`FOLDER_UNKNOWN`.

The first answer of `/` also has `attention`: the pages that need attention (publishable, edited or data updated) at
every depth,
at most 500 of them, with `total`, and the summaries of every folder above them. A client opens those branches with
one request; the other folders' counts are already right before they are opened.

## `pages.list` (query)

```json
{ "site": "lessons", "filter": "toPublish", "source": "drive", "cursor": "…", "limit": 50 }
```

Every page in path order, `limit` (1–500, default 50) at a time. `total` counts every page the filter keeps and does
not change between pages of the same releases. `filter`: `toPublish` (publishable), `notLive`, `edited`,
`dataUpdated`, or `attention` (publishable, edited or data updated). `source`: only the pages of that source.

A whole tree in one request ("Expand all" on a site of at most 500 pages): `pages.list` with `limit: 500`; every
page carries its `folder` and status, so the client groups and counts them as it does today.

## `pages.search` (query)

```json
{ "site": "lessons", "q": "beacon", "source": "drive", "limit": 50 }
```

Pages whose title or path holds `q` (1–200 characters, ignoring case), in path order, at most `limit` (1–200,
default 50); `total` counts every match. `folders` are the summaries of the folders above the pages answered, so a
client opens only those branches. There is no cursor: a client narrows the query instead.

## Cursors

A cursor is opaque. It holds the releases it was given for, what it lists (the folder; the filter and source) and
the last page given. A cursor of another list is `invalid` / `CURSOR_INVALID`; a cursor of releases that are no
longer current is `conflict` / `CURSOR_STALE`: start again from the first page.

## `select` of `channels.changes` and `channels.publish`

```json
{
  "site": "lessons",
  "select": { "folders": ["/lessons/ge/road-signs"], "pages": ["faq"], "exclude": ["road-signs-ka"] },
  "expect": { "preview": "sr_…" }
}
```

`channels.publish` takes `pages` (page IDs, as before) or `select`, not both. `select` names `pages`, `folders` or
both (at least one), and may name `exclude` (page IDs) and `excludeFolders` (folder paths). On the server,
against the preview of `expect.preview`:

- a named page is taken as it is (as with `pages`); a page that is not in that preview is `invalid` /
  `PAGE_NOT_IN_PREVIEW`;
- a named folder adds its publishable pages at every depth (`/` is the whole site); an unknown folder is
  `not_found` / `FOLDER_UNKNOWN`. A shared part in a named folder is taken like any page there;
- a folder in `excludeFolders` leaves out the pages beneath it; for a page inside both a named folder and an
  excluded one, the nearest of them decides: with `folders: ["/", "/lessons/ge"]` and
  `excludeFolders: ["/lessons"]`, `/lessons/ge` goes live and the rest of `/lessons` does not. An unknown
  folder is `not_found` / `FOLDER_UNKNOWN`;
- `exclude` is taken out last.

A selection with no page left is `refused` / `NOTHING_SELECTED`. A preview that moved on is `conflict` /
`PREVIEW_CHANGED`, and the publisher's own guard still refuses the operation when it moves before the commit.

`channels.publish` answers the operation and `selected`: the pages it publishes (`id`, `path`), in path order. The
operation stores those page IDs. Its retry (the same `idempotencyKey` and request) answers the same operation and
the same `selected`, also after live changed; another request with that key is `conflict` / `IDEMPOTENCY_CONFLICT`.

`channels.changes` with `select` answers what a publication of it would send: `selected` (the full page answers, as
`pages.list` gives them), `pages` (those of them that change live) and `onlyLive` (live-only pages in the named
folders). It refuses unknown pages and folders as `channels.publish` does, and answers an empty selection.
Without `select`, `channels.changes` is unchanged. With `detail` it also tells how each page differs
([release-diff.md](release-diff.md)).

For [publication with redirects](redirects.md#publication-and-rollback), pass the IDs from `selected` to
`redirects.review`. Send `expect.live` along with `expect.preview` and the returned `redirectReview` when
publishing. A different selection cannot reuse that confirmation.

## Access

The reads need the site's `read` action (every role of the organisation, the `ci` key too), as `channels.changes`;
`channels.publish` needs `publish.live`. A grant of another organisation is `forbidden` / `FORBIDDEN`, no grant is
`unauthorized` / `UNAUTHORIZED`, and a role without the action is `forbidden` / `ROLE_FORBIDS`. An answer holds the
pages of the named site only.

## Cost

Each request reads the two refs from the site's storage and the selection files of its sources. The rest, the pages
with their statuses and every folder's counts, is built once per preview, live release and selected snapshots and
kept in the server's memory (a few per site), so the answers after the first work on it. On 6,001 synthetic pages
(`test/core/pages-tree-large.test.js`) the first answer took about 110 ms and every later one under 5 ms on a laptop.
