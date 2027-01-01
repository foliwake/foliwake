# Release detail: how the preview differs from live

`channels.changes` with `detail: true` answers, before a publication, how the current preview differs from live, page by
page, and above all what pages would lose. It reads; it changes nothing. Without `detail` the answer is as before.

Two things are kept apart in it:

1. **Stored differences** are facts of two releases, named in `detail.releases`. They stay true whatever happens later.
2. **`detail.publication`** says what a publication of this preview does about code, by the rules that publish it. It
   is no promise that a publication will be accepted.

What cannot be known has a value of its own (`not-known`, `record-missing`, a `null` number). It is never told as
"none".

## Request

```json
{ "site": "lessons", "preview": "sr_…", "detail": true, "cursor": "…", "limit": 100 }
```

- `preview` is the preview the caller saw; another one now is `conflict` / `PREVIEW_CHANGED`.
- `select` ([pages-api.md](pages-api.md)) narrows the list to those pages. Which pages differ is then decided as for a
  publication of that selection: while new code waits, by path and by what a page is made from. How they differ is still
  told from the stored entries. A page whose role a result changes is listed too: a field of another page decides it.
- `limit` is 1 to 100 pages an answer, 100 by default. `cursor` and `limit` need `detail`.

The fields of the answer without `detail` (`preview`, `live`, `pages`, `onlyLive`, `selected`) are in every answer,
whole. `selected` carries the marks `edited` and `dataUpdated` of the Pages API, and `marks` says whether they could be
told. A publication without a selection sends exactly `pages`, against live as it was read: `expect.preview` pins the
preview. An optional `expect.live` also pins live and prevents rebasing.

## `detail`

| Field | Meaning |
| --- | --- |
| `releases` | Both releases: `id`, `generation`, `at`, `code`, `htmlContract`, `codeRevisions`, `sources`. `live` is null when nothing is live. |
| `sameCode` | Both run the same code release. Null when nothing is live. |
| `publication` | Below. Null when nothing is live: nothing is said then. |
| `warnings` | `{ "code", "page" }`, below. |
| `complete` | Every page of this answer was compared, and the header and footer pages and the other public addresses are known. |
| `addressesGone` | Addresses of live that are no pages, and that a result does not have or closes: `path`, `kind`, `how`, `when` (below). Null: not known. |
| `partsKnown` | False: which pages are headers and footers could not be read, and `shared` is null everywhere. |
| `names` | Whether Media told what its items are now: `read` or `unread`. Null: there was no item to ask about, or items are withheld. |
| `marks` | With `select`: `editsKnown` and `dataKnown` ([pages-api.md](pages-api.md)). False: the mark is false everywhere because it is not known. `dataKnown` is always false here: telling it costs a read for every page of the preview; `pages.list` tells it. Null without `select`. |
| `total`, `pages`, `cursor` | The pages that differ, those only on live and those whose role changes too, by address. |

`sources` are the snapshots the operation of that release was given, with their upstream revisions; null means "not
recorded on this server". The other pages of a release may come from earlier snapshots. `codeRevisions` are all the
revisions its code is recorded to come from (equal files give one code release); empty means "not recorded".

### `detail.publication`

| `code` | What a publication does |
| --- | --- |
| `pages-only` | The preview brings no code. Pages go live, live keeps its code. |
| `pages-and-code` | The preview was prepared for `newCode`, which is not live. The two go live as one release, for which every live page is built again on that code; the pages alone are refused. |
| `code-waits` | The preview was built on `newCode`, which waits for its release. Pages may go live before it: they are built again on live's code. |

Where pages are built again, what goes live may differ byte for byte from the stored pages compared here. It may also be
identical.

`onlyLive` says what becomes of the pages only on live. `stay`: a publication leaves them. `removed-by-migration`: a
migration made this preview, whatever its code. A publication of pages leaves them, but the commit of this very preview
(`migration.commit`), when it is accepted, takes them off live.

`blocked` lists the reasons for a refusal that are known now: `SNAPSHOT_CHANGED` (with its `source`), `CODE_CHANGED`,
`PREVIEW_UNVERIFIED`, as the dashboard tells them. They may be overstated: a source that changed in its tables alone can
pass. An empty list is no promise: running operations, addresses that are taken, and blocks the code cannot build are
not looked at. Null: they could not be told.

### Public addresses that go

A preview can go live in up to three ways, and what becomes of a public address is judged in the result of each, never
against the preview alone:

| `when` | The result |
| --- | --- |
| `pages` | Live's pages with those sent in their place (with `select`: the selected ones), on live's code. Not with `pages-and-code`. |
| `new-code` | The same pages on `newCode`. |
| `migration` | The preview as it is, on its code: the commit of a preview a migration made. |

`PAGE_BECOMES_PART`, `PART_BECOMES_PAGE`, `PUBLIC_ADDRESS_GONE` and `ACCESS_RULES_DIFFER` carry `when`: the results they
are about. `addressesGone` lists what the origin answers from a release beside its pages. `how` is `removed`: a result
does not have it, whoever may read it on live, where it may ask for a token already; or `closed`: anyone may read it
on live, and it would ask for a token. The second is decided by the origin's own function from the access rules of the
code (`access.yaml`) and from what the address holds: a restricted page that joins a public index closes the index,
with the same rules. It counts where the origin applies such rules, which the engine cannot see; nor does it see an
emergency restriction. One address may be there twice, gone in another way in another result. The kinds:

- `index`: a query index, at its target in `query.yaml`;
- `sitemap`: the sitemap, at its target. It goes when the result's code asks for none, or when its rules or its pages
  leave nothing to list. Live has one only while its files are for the site's live address;
- `icon`: `/favicon.ico`, the redirect to the icon that `site.yaml` names;
- `plain`: `/index.plain.html`, which answers 409 once a release has both `/` and `/index`.

Redirects have their own comparison. The origin serves no feeds. `/robots.txt` (releases-delivery.md §3.8) is not
compared yet: a result whose code has no `robots.txt` any more is not told. Discovery is independent of a
release. The plain HTML of a page goes with the page and that of a header or footer stays. Files of a code release
and stored media stay public once they were live.

### Redirects

When either release has a [redirect table](redirects.md), `detail.redirects` gives the number of explicit rows
in `live` and `preview`, plus `added`, `removed` and `changed` counts by source path. A new destination, status
or slash policy counts as a change. Moving a row to another line alone does not. These are site-wide counts
even for a page selection. Publishing selected pages alone does not include table edits.
Both comparisons use the full verified redirect table, including all parts. The storage graph also compares
the private root and part keys when the site releases have the same content release.

Use [redirects.list](redirects.md#paging) with `channel: "changes"` to inspect the stored rows.
For the actual selection, [redirects.review](redirects.md#publication-and-rollback) also shows which rules
would be left out if some preview pages stayed off live.

`channels.rollbackChanges` accepts `site` and either `to` or `before`. When either side has a table,
`redirects.changes` compares table digests and visible prefix coverage. A change in the displayed counts or
examples can replace a prefix row even when only the pages changed. A digest change alone also counts.
`redirects.rows` shows changes from live to the target, with additions returning and removals
disappearing. A change of provenance alone can change the digest without changing any answers.
The optional `limit` and `cursor` page only this comparison. Its `total` and next `cursor` are under `redirects`.
The cursor pins live and the target. If a table or either release's code facts cannot be read, or the caller
lacks preview permission, `complete` is false and `rows` is empty. The digest comparison remains available.
`pagesNow` and `pagesAfter` count the pages on live now and after the rollback, without the header and footer that the
code of each side names. 0 after it means that the site goes offline. Null: the code of that side cannot be read.
The site's read permission covers the full page comparison, including restricted pages. Access rules withhold
only redirect details.
Use the returned `live` as `expect.live` for `channels.rollback`, which still requires rollback permission.

### A page

| Field | Meaning |
| --- | --- |
| `change` | `new`; `changed`; `moved`: another address, and its content may differ too; `live-only`; `role`: its entry is the same, and it becomes a header or footer in a result, or stops being one. Such a page is not in the top-level `pages`: a publication of the page that names it, or of code, changes its role. |
| `path`, `livePath` | Its address in the preview, and on live. A page that moved leaves `livePath`. |
| `livePathTakenBy` | For `moved` and `live-only`: the page the preview has at that address, or null. |
| `shared` | Its address is named as a header or footer: `slots`, the number of `pages` that name it, and `present`, whether the release has a page there, per channel by that channel's own code and page fields. A change of it changes no page that does not name it. It is a number of names, not of pages that show it: without `present` none does, and the origin leaves out a part that its access rules or an emergency restriction close. A page only on live is told by its live address on both channels. |
| `difference` | How it differs. Null for a page on one side only. |

`difference`:

- `sameInputs`: true when both are made from the same source and bound to the same versions of data and items. While
  new code waits, such a page differs by the code alone. False means "not the same, or not recorded".
- `items`: the items of the media catalog, compared by item and by the occurrences that use it
  ([media-catalog.md](media-catalog.md) §7.1). `live` and `preview` list the versions with the number of places of each.
  `kind` is `image` or the kind of a file. `now` is the item's title, path and version in Media today; null with
  `names: "read"` means that Media has no such item for this caller. `change`:
  - `removed` (at no place any more), `added`, `fewer`, `more`: by the number of places;
  - `replaced`: at the same occurrences on both sides, and `replaced` counts those with another version. Two versions
    that changed places are two;
  - `other-versions`: other versions, and which place got which is not certain.

  Occurrences in running text are numbered, so an insertion or a removal shifts them. An item at other occurrences than
  before is told by its numbers alone, with `replaced: null`. That an item only moved on the page, or that two versions
  of it did, is not told as an item change; `other` is not `none` then.
- `items.state` other than `compared`: the record that holds the places is gone (`record-missing`) or damaged
  (`record-unreadable`), also by a use that does not fit the kind of its item, or the entry's binding itself is not
  whole (`binding-unreadable`): a list of versions without a record, a record without versions, a value no engine
  writes, or linked files that are not exactly the rows and stored copies the versions give
  ([media-catalog.md](media-catalog.md) §7.2). With a whole list of versions it still tells what is
  `removed` or `added` as a whole, and `other-versions`; every number is null. No change listed then does not mean that
  there is none.
- `files`: the data files of the page's source, by name, `added`, `removed` or `changed` (other bytes), with the files
  prepared beside them (`companionOf`). `state: "unreadable"`: the list or the record of one is damaged, and none is
  told. How often a page links a file is not told.
- `items.details` and `files.details` are `withheld` for a caller who may not read them (below): `changes` is empty
  then, and `count` and the warnings are told all the same.
- `pictureFiles`: the stored files the pictures of the page are made of have no names, so only the lists are compared:
  `same`; `fewer`: live lists files the preview does not, and the preview adds none; `differ`; `not-known`: the lists
  differ, and a changed picture of the catalog may be why, or which files are data files cannot be told. `same` does not
  say how often a picture of the source is shown.
- `other`: a difference besides those, such as the text or values from collections. `none`: the stored entries are
  equal, and only the address, the role or the HTML contract is another one. `not-known`: what is told above may be the
  whole difference, or not.

### Warnings

| `code` | Meaning |
| --- | --- |
| `PAGE_LOST_PICTURES` | The page shows a picture of Media at fewer places than on live, or not at all. |
| `PAGE_LOST_FILES` | The same for another file of Media, or a data file of its source is gone from the page. |
| `PAGE_FEWER_PICTURE_FILES` | Live lists more stored picture files than the preview: a picture may be gone. Also when `pictureFiles` is `differ` or `not-known`, since a changed picture of Media cannot excuse the fall, and beside `PAGE_LOST_PICTURES`, which may be the reason. |
| `PAGE_NOT_COMPARED` | `items.state` or `files.state` is not `compared`. |
| `PAGE_BECOMES_PART` | A page of live is a header or footer in a result: its public address goes. |
| `PART_BECOMES_PAGE` | A header or footer of live is a page of its own in a result: it gets a public address. |
| `PUBLIC_ADDRESS_GONE` | `addressesGone` lists one or more. |
| `ADDRESSES_NOT_KNOWN` | The records of a code release could not be read, or are damaged: `addressesGone` is null, and no page is told to become a header or footer, or to stop being one. |
| `ACCESS_RULES_DIFFER` | The code of a result has other access rules than live's: addresses may close or open. Those that are no pages and close are in `addressesGone`; which pages do is not told. |
| `PAGES_ONLY_ON_LIVE` | Live has pages the preview does not (with `select`: in its folders). |
| `PARTS_NOT_KNOWN` | `partsKnown` is false. |
| `PREVIEW_MOVED`, `LIVE_MOVED` | The channel has another release now than the one compared. |

`page` is the page's ID, or null for a warning about the whole. The pages' warnings come first and are about the pages
of that answer; the others are repeated in every answer of a list. More codes may be added.

## Long lists, and releases that move

The cursor names both releases. When one of them is another one now, the next answer is refused: `PREVIEW_CHANGED`, or
`CURSOR_STALE` for live; start again. Both references are read once more at the end of every answer, the only one too,
and `PREVIEW_MOVED` and `LIVE_MOVED` tell a change while it was made. A selection is resolved against the same two
releases.

## Access

The site's `read` action, as `channels.changes`. The answer tells each fact only to who may ask its own endpoint:

| Facts | Right |
| --- | --- |
| Releases, code, revisions, source snapshots, `publication` | `read`, as `sites.status` and `sources.list` |
| Pages: ids, addresses, titles, changes, `shared`, `selected` | `read`, as `pages.list` |
| `sameInputs`, `pictureFiles`, `other`, `state`, `count`, warnings | `read`: they say that something differs and name nothing |
| `items.changes`: ids, kinds, versions, places, names | `media.read`, as `media.uses` |
| `files.changes`: names, companions, hashes, sizes | `files.read`, as the files API |

A CI key has `read` alone. The key of the author extension may ask `channels.changes`, but not with `detail`
(`forbidden` / `KEY_FORBIDS`): it may not ask for the status or the pages of a site either.

## Cost

An answer reads the two references twice. The releases and the records of their code are read once and kept in the
server's memory. A page costs reads only when its items differ: one uses record for each side, at most 200 an answer, 8
at a time, with a selection too. The catalog is read once an answer, and only when an item is named. Nothing is written.
A storage that does not answer for a uses record fails the request; it is never told as a missing record.

## Not told

- Texts, and which values from collections changed: `other` tells that there is a difference.
- The changed files of the code, and what they change on pages: `sameCode` tells that the code is another one.
- The rows of query indexes and of the sitemap, which follow from the pages and the code. That one goes is told.
- Which pages other access rules close, and a page that moves to an address the same rules close.
- A picture lost beside a new one with as many stored files, or more: `pictureFiles` is `differ` or `not-known` then.
- Edits of the sources that are in no preview, and pages an update of the preview left out for their errors.
- Pages only on live outside the folders of a `select`.
