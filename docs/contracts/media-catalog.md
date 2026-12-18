# Media catalog: journal, release bindings, delivery authorization

Status: **draft.** Nothing in the engine implements this document yet. It is written first so that the parts that
follow are built against one text and one set of golden vectors (§10). A part marked **reserved** is named here
so that later work does not collide with it; its rules are not fixed yet.

The catalog gives names to files that the store already holds by hash. It is a layer of records above the store,
not a second store: bytes stay at `media/<sha256>.<ext>` ([files-api.md](files-api.md)) or at the private key of
§8, once. Three contracts make it up:

- **A. The catalog journal** (§2–§5): an append-only list of changes in the store. One create-only write commits a
  change. The state is what a replay of the journal gives; any index or database is a cache of it.
- **B. Release bindings** (§6–§7): content names an item; a release records the exact version it was built with.
  Delivery never reads the catalog.
- **C. Delivery authorization** (§8–§9): which stored bytes an origin may ever send, and the one access check
  every other read goes through.

Records are JSON. Keys of this document are relative to a store, as in
[releases-delivery.md](releases-delivery.md) §2.

## 1. Terms

- **Scope**: the owner of a catalog. `{"org": "<org>", "site": "<site>"}` is the files of one site;
  `{"org": "<org>", "library": true}` is the organisation library (**reserved**: its rights and its store are not
  fixed yet). Every record names its scope; a reader refuses a record of another scope.
- **Item**: one named thing, with a permanent id, a kind, a path and versions.
- **Id**: `as_` (site files) or `ao_` (library) and 20 characters of lower-case Crockford base32
  (`0-9 a-h j k m n p-t v-z`). An id is never used again, also after its item is gone.
- **Kind**: an id of the engine's kinds registry (`image`, `audio`, `indexed`, `geojson`, `text`). An item never
  changes kind.
- **Path**: where people find the item, without a file extension: one to ten segments joined by `/`, each
  `[a-z0-9][a-z0-9_-]*`, at most 200 characters. A path is metadata. It is never part of a store key.
- **Alias**: a former path of an item. It resolves to that item until it is released (**reserved**).
- **Version**: `n` (1, 2, …) of an item: a hash, a format, a size and a class. Version numbers are given once and
  never reused. An item has one **current** version.
- **Class**: `media` (bytes an origin may send once a live release lists them) or `private` (§8).
- **Epoch**: one lifetime of a store as the home of a journal (§2.2).

## 2. Store layout

| Key | Written | Holds |
| --- | --- | --- |
| `catalog/v1/epoch.json` | over the token read | which epoch is the truth (§2.2) |
| `catalog/v1/journal/<epoch>/<seq>.json` | create-only | one entry (§3): the commit point of its changes |
| `catalog/v1/journal/<epoch>/head.json` | over the token read, upward only | `{schema, epoch, seq, snapshot}`: a hint where to start reading |
| `catalog/v1/snapshots/<seq>.json` | create-only | a snapshot manifest (§5) |
| `catalog/v1/snapshots/shards/<sha256>.json` | create-only | one shard of a snapshot, named by its own digest |

`<seq>` is the sequence number in 12 decimal digits, zero-padded. `<epoch>` is `ep_` and 20 characters of the
alphabet of §1. Only `epoch.json` and `head.json` are ever replaced in place.

### 2.1 Canonical bytes and digests

- A record is stored as its **canonical JSON** (RFC 8785 as far as it applies): object keys sorted by UTF-16 code
  unit, no white space, strings as JSON writes them. A record holds strings, safe integers, booleans, `null`,
  arrays and plain objects, and nothing else: no fraction, no exponent.
- The **digest** of a record is `sha256:` and the lower-case hex SHA-256 of those bytes. The stored object of a
  create-only record is exactly those bytes, so the digest is also the hash of the object.
- Times are UTC in the form `2026-01-05T09:00:00Z`, to the second.

### 2.2 Epochs

A late write must never extend a journal. A request that a process sent before it died can still arrive after the
site moved to other storage, or moved back. So a journal lives under an epoch:

- `epoch.json` is `{"schema": "catalog-epoch/1", "scope", "epoch", "generation", "previous"}`. It names the one
  epoch that is the truth. It is written last when a store becomes the home of the journal, by the writer that
  holds the switch, after the new epoch's first entry exists. `generation` grows by one each time.
- An epoch that `epoch.json` does not name is not read, whatever it holds.
- The first entry of an epoch holds the change `epoch.open` (§4.1). Sequence numbers go on across epochs.
- An epoch is read only up to the sequence its successor's first entry follows. A key that appears under a closed
  epoch later is outside every reader's path.
- A writer writes only under the epoch that `epoch.json` names when it reads up to the head.

## 3. Entries

```json
{
  "schema": "catalog-entry/1",
  "scope": { "org": "default", "site": "example" },
  "epoch": "ep_0v3k8m2q7x1c5b9n4d6f",
  "seq": 3,
  "prev": "sha256:<digest of entry 2>",
  "request": {
    "id": "rq_20260105T100000Z_2c3d4e5f6a7b",
    "at": "2026-01-05T10:00:00Z",
    "by": "acct_0123456789abcdef",
    "payload": "sha256:<digest of changes>"
  },
  "job": null,
  "changes": [
    {
      "op": "version.add",
      "item": "as_7k2m9x4q1c8v5b3n6d0f",
      "expect": { "rev": 1 },
      "version": { "sha256": "<64 hex>", "ext": "png", "bytes": 501220, "class": "private" }
    }
  ]
}
```

- `seq` starts at 1 and grows by one. `prev` is the digest of the entry before it, `null` for entry 1.
- `request.id` is made once by the caller, `rq_<time>_<12 characters>`, and sent again unchanged on every retry.
  `request.at` is the time in the id, never the time of a retry. `request.by` is the principal.
- `request.payload` is the digest of `changes`. Two requests with one id and different payloads are different
  requests.
- `job` is `null`, or `{"id", "generation"}` of the long job the entry belongs to (**reserved**).
- `changes` are applied together, in order, or not at all.

### 3.1 Committing

A writer that wants to commit a request:

1. reads the journal up to its newest entry `N` (from `head.json` on, until an entry is missing);
2. answers from the state when the request id is already there (§4.2);
3. checks every change against the state at `N` and refuses a request that would be void;
4. writes entry `N+1` create-only;
5. whatever that write answered (created, already there, or no answer), reads the entry that is at `N+1` now,
   replays it, and answers from the request record of the replayed state: `applied`, or `void` with its reason;
   a request id found there with another payload is refused; a request that is not there means another writer
   took `N+1`, and the writer starts again at 3.

A write whose outcome is unknown is resolved by reading the key; when it is missing, the same entry is written
again. `head.json` is moved afterwards and only upward. Losing that write loses nothing.

A request whose time is more than 24 hours before, or more than 5 minutes after, the accepting server's clock is
refused before step 1.

## 4. Replay

The state of a scope is the result of applying its entries in order to the empty state. Replay uses the entries
and nothing else: no clock, no setting of the machine it runs on.

```json
{
  "schema": "catalog-state/1",
  "scope": { "org": "default", "site": "example" },
  "epoch": "ep_0v3k8m2q7x1c5b9n4d6f",
  "seq": 6,
  "journal_time": "2026-01-06T08:01:00Z",
  "items": { "<id>": { "…": "§4.4" } },
  "requests": { "<request id>": { "seq": 3, "payload": "sha256:…", "result": "applied" } },
  "jobs": {}
}
```

**Journal time** is the latest `request.at` of the entries replayed so far, whatever their result.

### 4.1 Changes

| Change | Fields | Applies when | Effect |
| --- | --- | --- | --- |
| `epoch.open` | `previous` | `previous` is the state's epoch (`null` for the first) | the state's epoch is the entry's |
| `item.create` | `item`, `kind`, `path`, `title`, `version` | the id is unused; the path is no item's path or alias | a new item at revision 1 with version 1 |
| `version.add` | `item`, `expect.rev`, `version` | the item has that revision | the next version number; it becomes current |
| `item.edit` | `item`, `expect.rev`, `set` | the item has that revision | `set.title`, `set.tags`, and each key of `set.fields`, replace what was there |
| `item.move` | `item`, `expect.rev`, `to` | the item has that revision; `to` is no other item's path or alias | the old path becomes an alias; `to` is the path |

- Every change of an item adds one to its `rev`. A writer says which revision it saw (`expect.rev`), so of two
  writers that started from the same revision one is refused.
- `tags` and `aliases` are kept sorted. A move onto one of the item's own aliases makes that alias the path.
- A `version` in a change is `{sha256, ext, bytes, class}`. Replay adds `n`, and `at` and `by` of the request.
- Reserved changes, with rules still to be written: `item.trash`, `item.restore`, `folder.move`, `origin.bind`,
  `version.prune`, `item.purge`, `alias.release`, and the `job.*` family. A reader that meets a change it does not
  know stops (§4.3).

### 4.2 Void entries

An entry is **void** when it is well formed and in its place, and one of these holds. It stays in the journal and
changes nothing but the request records, the sequence and journal time.

| Reason | When |
| --- | --- |
| `request-reused` | the state already has a record of this request id |
| `request-expired` | `request.at` is more than 24 hours before journal time |
| `item-changed` | `expect.rev` is not the item's revision |
| `unknown-item` | the item does not exist |
| `item-exists` | `item.create` names an id that exists |
| `name-taken` | the path is another item's path or alias |

The request record of an entry is `{seq, payload, result}` with `result` `applied` or `void`, and `reason` when
void. **The first record of a request id stands**: a later entry with the same id does not replace it. A state
keeps the records of the last 48 hours of journal time at least.

### 4.3 Integrity failures

These are not void. A reader stops, and writers of the scope stop, until a person has looked:

- the record does not parse, or its `schema` is not `catalog-entry/1`;
- its scope is not the journal's;
- its `seq` is not the next one, or its `prev` is not the digest of the entry before it;
- its `request.payload` is not the digest of its `changes`;
- its epoch is not the state's, and it holds no `epoch.open`;
- it holds a change this reader does not know.

### 4.4 Items

```json
{
  "id": "as_7k2m9x4q1c8v5b3n6d0f",
  "kind": "image",
  "path": "maneuvers/driver-left-arm",
  "title": "Arm signal, left turn",
  "aliases": ["signals/arm-left"],
  "tags": ["maneuvers", "signals"],
  "fields": { "alt": { "en": "A driver signals a left turn by arm." } },
  "origins": [],
  "state": "active",
  "rev": 4,
  "current": 2,
  "versions": [
    { "n": 1, "sha256": "<64 hex>", "ext": "png", "bytes": 482113, "class": "private", "at": "…", "by": "…" },
    { "n": 2, "sha256": "<64 hex>", "ext": "png", "bytes": 501220, "class": "private", "at": "…", "by": "…" }
  ],
  "created": { "at": "2026-01-05T09:01:00Z", "by": "acct_0123456789abcdef" }
}
```

- `fields.alt` is one text or a map from language to text. Other fields are **reserved**.
- `state` is `active`; `trashed` is **reserved**.
- `origins` is **reserved** for where a source first showed the item.
- Facts that the bytes fix (dimensions, duration, the validation receipt) are not item fields. They stay with the
  bytes ([files-api.md](files-api.md), "Records in the site's store").

## 5. Snapshots

A snapshot is a shortcut for a replay, never a truth of its own.

- The **manifest** is `{"schema": "catalog-snapshot/1", "scope", "epoch", "seq", "entry", "state", "shards"}`.
  `entry` is the digest of entry `seq`: the anchor. `state` is the digest of the state record after `seq`.
  `shards` lists `{key, digest}` of every shard.
- A **shard** is `{"schema": "catalog-shard/1", "index", "of", "items", "meta"?}`. The shards of a snapshot hold
  every item once. Exactly one shard has `meta`: `{requests, jobs, journal_time}`. A shard's key is
  `catalog/v1/snapshots/shards/<the hex of its digest>.json`.
- The state a snapshot stands for is the state record put together from the manifest (`scope`, `epoch`, `seq`),
  the items of all shards and the one `meta`. Its digest must be `state`, however the items were cut into shards.
- A reader uses a snapshot only after it read entry `seq` and found its digest equal to `entry`, read every shard
  and found its digest equal to the listed one, and found the digest of the assembled state equal to `state`. A
  snapshot that fails is skipped; the journal is replayed from an earlier snapshot or from entry 1.
- A snapshot is made from the snapshot before it and the entries after it, never from a cache of the state.

## 6. References

Content names an item with a reference in the place of a path:

| Form | Names |
| --- | --- |
| `asset:<path>` | the item of the page's site with that path or alias |
| `asset:~<id>` | the item with that id |
| `asset:@org/<path>` | the item of the organisation library (**reserved**) |

- `<path>` and `<id>` are those of §1. `@` after any form is **reserved** for a version.
- No form has a lookup order between scopes: a site name never hides a library name.
- A reference stands where an image path or a link to a file stands today: a Markdown image, a Markdown link, the
  page field `image`, a block field that takes an image or a file
  ([content-components.md](content-components.md) §5).
- A reference by path is resolved to an **id** when its source is read, and the id is kept with the page's source
  inputs. A path that is later given to another item does not change what a page that was already read names.

## 7. Release bindings

### 7.1 The record

A content entry ([releases-delivery.md](releases-delivery.md) §3.1) of a page that names items carries
`metadata.assets`. A page without items does not carry the key, so its entry and its digest are what they were.

```json
{
  "versions": {
    "as_7k2m9x4q1c8v5b3n6d0f@2": {
      "sha256": "<64 hex>",
      "ext": "png",
      "kind": "image",
      "bytes": 501220,
      "class": "private"
    }
  },
  "uses": [
    {
      "occ": "body:image:1",
      "as": "asset:signals/arm-left",
      "use": "image",
      "to": "as_7k2m9x4q1c8v5b3n6d0f@2",
      "took": { "alt": "A driver signals a left turn by arm." }
    },
    {
      "occ": "body:image:2",
      "as": "asset:~as_7k2m9x4q1c8v5b3n6d0f",
      "use": "image",
      "to": "as_7k2m9x4q1c8v5b3n6d0f@2",
      "took": {}
    }
  ]
}
```

- `versions` is keyed by `<id>@<n>`. A page may bind two versions of one item; they are two rows.
- `uses` has one row for each place the page names an item, in document order.
- `occ` is the occurrence: `<place>:<use>:<ordinal>`. `<place>` is `body`, `front` (a page field) or
  `block-<ordinal of the block>-<field>`; `<use>` is `image` or `file`; the ordinal counts from 1 among the
  references of that place and use. It is the key by which a later build finds the values of an earlier one.
- `as` is the reference as the author wrote it. `to` is the key of the bound version.
- `took` holds every value the page's HTML took from the item for this occurrence, as it was written into the
  HTML: `alt` (when the author wrote none), `focus` (two integers, per mille of width and height), and for a link
  to a file `name`, the file name shown: the last segment of the authored reference and the version's extension.
  A value the page did not take is absent.

### 7.2 What an entry lists

- A version of class `media` is delivered: its key `media/<sha256>.<ext>` is in the entry's `media`.
- A version of class `private` is never in `media`. For an image the entry lists the variants made from it, as
  today.

### 7.3 Two identities

| Identity | Covers | Answers |
| --- | --- | --- |
| Source identity (`source_digest`) | the page's own inputs, and for each reference its text and the id it resolved to | did the author change the page |
| **Bindings digest**: the digest of `{"versions", "uses"}` of §7.1 | the versions bound and the values taken | would a build differ |

- The source identity holds no version: replacing an item's bytes does not change it.
- The bindings digest is computed from the record; it is not stored in its place.

### 7.4 When a binding is made

- A build of a page resolves each reference to the item's current version and writes the record of §7.1.
- A publication of a reviewed preview builds each page with the versions and the `took` values of the reviewed
  entry, matched by `occ`. A change in the catalog after the review changes nothing of what goes live.
- A build that cannot get a bound version's bytes is refused.
- A rollback makes an earlier release's entries live again, bindings included. It does not change the catalog.

## 8. Key classes

| Class | Key | May be sent by |
| --- | --- | --- |
| `media` | `media/<sha256>.<ext>` | an origin, when a committed live release of the site lists the key ([releases-delivery.md](releases-delivery.md) §2.1) |
| `private` | `private/<sha256>.<ext>` | the engine's authenticated API only, after the check of §9 |

- The class of a version follows its kind: an `image` original is `private`; `audio`, `indexed`, `geojson` and
  `text` are `media`. Build inputs and other bytes that must never be public are `private`.
- No origin, no read broker and no public address reads a `private/` key, in any way of reading: whole, by range,
  for its headers or as a stream.
- A release never lists a `private/` key in `media`, and nothing that names bytes by hash alone (a batch check, a
  link to a file) can name one.
- The same bytes may exist in both classes. They are then two objects, on purpose.
- Derived private files have keys below `private/derived/` (**reserved**).

## 9. The access check

Every read or use of an item, by whatever way it is reached, passes one check:

`mayUse(grant, item, action)`, with `action` one of `read`, `write`.

- `item` is the item itself. A request that came by an alias, an old path or an id is resolved first; the name
  that was asked is never what is checked.
- The check answers yes only when the item's scope is one the grant covers: the site of the request, in the
  organisation of that site.
- A change that touches two places (a move) is checked for both.
- It is called on every way to an item: the catalog's procedures, reads of bytes, lists and counts, a source that
  resolves a reference, and work that runs later on someone's behalf, which is checked again when it runs.
- **Reserved**: rules for people and groups inside a scope, and the rights of the organisation library. They are
  added inside this check; no caller changes.

## 10. Golden vectors

`test/fixtures/media-catalog/` holds one small journal and what follows from it. `test/catalog/vectors.test.js`
checks them; `test/fixtures/media-catalog/build.mjs` writes them again from their inputs.

| File | Holds |
| --- | --- |
| `journal.json` | six entries, each with its key, digest and size: the first epoch, a new item, a second version, an edit, a move, and a `version.add` that is void (`item-changed`) |
| `state.json` | the state after entry 6, with its digest |
| `snapshot.json` | the manifest of a snapshot after entry 6 and its one shard |
| `binding.json` | the `metadata.assets` record of §7.1 and its bindings digest |

An implementation is held to these files: it serializes each record to the listed size and digest, replays the
journal to the listed state, accepts the snapshot by the rules of §5, and gives the binding its digest.
