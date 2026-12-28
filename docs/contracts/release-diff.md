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
  told from the stored entries.
- `limit` is 1 to 100 pages an answer, 100 by default. `cursor` and `limit` need `detail`.

The fields of the answer without `detail` (`preview`, `live`, `pages`, `onlyLive`, `selected`) are in every answer,
whole. A publication without a selection sends exactly `pages`, against live as it was read: `expect.preview` pins the
preview and not live.

## `detail`

| Field | Meaning |
| --- | --- |
| `releases` | Both releases: `id`, `generation`, `at`, `code`, `htmlContract`, `codeRevisions`, `sources`. `live` is null when nothing is live. |
| `sameCode` | Both run the same code release. Null when nothing is live. |
| `publication` | Below. Null when nothing is live: nothing is said then. |
| `warnings` | `{ "code", "page" }`, below. |
| `complete` | Every page of this answer was compared, and the header and footer pages are known. |
| `partsKnown` | False: which pages are headers and footers could not be read, and `shared` is null everywhere. |
| `names` | Whether Media told what its items are now: `read`, `unread`, or `not-allowed` for this caller. Null: there was no item to ask about. |
| `total`, `pages`, `cursor` | The pages that differ, those only on live too, by address. |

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

`onlyLive` says what becomes of the pages only on live. `stay`: a publication leaves them. `removed-with-the-code`: a
publication of pages leaves them, but the release of the waiting code with this very preview (`migration.commit`) takes
them off live.

`blocked` lists the reasons for a refusal that are known now: `SNAPSHOT_CHANGED` (with its `source`), `CODE_CHANGED`,
`PREVIEW_UNVERIFIED`, as the dashboard tells them. They may be overstated: a source that changed in its tables alone can
pass. An empty list is no promise, and running operations are not looked at. Null: they could not be told.

### A page

| Field | Meaning |
| --- | --- |
| `change` | `new`; `changed`; `moved`: another address, and its content may differ too; `live-only`. |
| `path`, `livePath` | Its address in the preview, and on live. A page that moved leaves `livePath`. |
| `livePathTakenBy` | For `moved` and `live-only`: the page the preview has at that address, or null. |
| `shared` | It is a header or footer page: `slots`, and the number of `pages` that show it, per channel by that channel's own code and page fields. A change of it changes those pages and no others. |
| `difference` | How it differs. Null for a page on one side only. |

`difference`:

- `sameInputs`: true when both are made from the same source and bound to the same versions of data and items. While
  new code waits, such a page differs by the code alone. False means "not the same, or not recorded".
- `items`: the items of the media catalog, by item and by the number of places of the page that use each version
  ([media-catalog.md](media-catalog.md) §7.1). `change`: `removed` (at no place any more), `added`, `fewer`, `more`,
  `replaced` (at as many places, some with another version). `replaced` counts the places that kept the item and got
  another version. `kind` is `image` or the kind of a file. `now` is the item's title, path and version in Media today;
  null with `names: "read"` means that Media has no such item for this caller.
- `items.state` other than `compared`: the record that holds the places is gone (`record-missing`) or damaged
  (`record-unreadable`). The lists of versions still tell what is `removed` or `added` as a whole, and
  `other-versions`; every number is null. No change listed then does not mean that there is none.
- `files`: the data files of the page's source, by name, `added`, `removed` or `changed` (other bytes), with the files
  prepared beside them (`companionOf`).
- `pictureFiles`: the stored files the pictures of the page are made of have no names, so only the lists are compared:
  `same`; `fewer`: live lists files the preview does not, and the preview adds none; `differ`; `not-known`: the lists
  differ, and a changed picture of the catalog may be why. `same` does not say how often a picture of the source is
  shown.
- `other`: a difference besides those, such as the text. `none`: the stored entries are equal, and the page only moved
  or the HTML contract is another one. `not-known`: what is told above may be the whole difference, or not.

### Warnings

| `code` | Meaning |
| --- | --- |
| `PAGE_LOST_PICTURES` | The page shows a picture of Media at fewer places than on live, or not at all. |
| `PAGE_LOST_FILES` | The same for another file of Media, or a data file of its source is gone from the page. |
| `PAGE_FEWER_PICTURE_FILES` | `pictureFiles` is `fewer`: a picture of the source may be gone. |
| `PAGE_NOT_COMPARED` | `items.state` is not `compared`. |
| `PAGES_ONLY_ON_LIVE` | Live has pages the preview does not (with `select`: in its folders). |
| `PARTS_NOT_KNOWN` | `partsKnown` is false. |
| `PREVIEW_MOVED`, `LIVE_MOVED` | The channel has another release now than the one compared. |

`page` is the page's ID, or null for a warning about the whole. The pages' warnings come first and are about the pages of
that answer; the others are repeated in every answer of a list. More codes may be added.

## Long lists, and releases that move

The cursor names both releases. When one of them is another one now, the next answer is refused: `PREVIEW_CHANGED`, or
`CURSOR_STALE` for live; start again. Both references are read once more at the end of every answer, the only one too, and
`PREVIEW_MOVED` and `LIVE_MOVED` tell a change while it was made. With `select`, a site that changes at each of two
attempts is `busy` / `SITE_CHANGING`.

## Access

The site's `read` action, as `channels.changes`. The names of items are told only to a caller with `media.read`; others
get their IDs.

## Cost

An answer reads the two references twice. The releases and the records of their code are read once and kept in the
server's memory. A page costs reads only when its items differ: one uses record for each side, at most 200 an answer, 8
at a time. The catalog is read once an answer, and only when an item is named. A storage that does not answer for a uses
record fails the request; it is never told as a missing record.
