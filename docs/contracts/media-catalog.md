# Media catalog: journal, release bindings, delivery authorization

Status: **draft.** Nothing in the engine implements this document yet. It is written first so that the parts that
follow are built against one text and one set of golden vectors (§10). A part marked **reserved** is named here
so that later work does not collide with it; its rules are not fixed yet. A part marked **open** is a question
that must be settled before the part that needs it is built.

The catalog gives names to files that the store already holds by hash. It is a layer of records above the store,
not a second store: bytes stay at `media/<sha256>.<ext>` ([files-api.md](files-api.md)) or at the private key of
§8, once. Three contracts make it up:

- **A. The catalog journal** (§2–§5): an append-only list of changes in the store. One create-only write commits a
  change. The state is what a replay of the journal gives; any index or database is a cache of it.
- **B. Release bindings** (§6–§7): content names an item; a release records the exact version it was built with
  and the values the page took from it. Delivery never reads the catalog.
- **C. Delivery authorization** (§8–§9): which stored bytes an origin may ever send, and the one access check
  every other read goes through.

Records are JSON. Keys of this document are relative to a store, as in
[releases-delivery.md](releases-delivery.md) §2.

## 1. Terms

- **Scope**: the owner of a catalog. `{"org": "<org>", "site": "<site>"}` is the files of one site;
  `{"org": "<org>", "library": true}` is the organisation library (**reserved**: its rights and its store are not
  fixed yet). Records stored on their own (entries, `epoch.json`, snapshot manifests) name their scope; a record
  held in another takes the scope of the one that holds it (an item or a request record that of its state, a shard
  that of its manifest), and a head that of its store. A reader refuses a record of another scope.
- **Item**: one named thing, with a permanent id, a kind, a path and versions.
- **Id**: `as_` (site files) or `ao_` (library) and 20 characters of lower-case Crockford base32
  (`0-9 a-h j k m n p-t v-z`). An id is never used again, also after its item is gone.
- **Kind**: an id of the engine's kinds registry (§4.1). An item never changes kind.
- **Path**: where people find the item, without a file extension: one to ten segments joined by `/`, each
  `[a-z0-9][a-z0-9_-]*`, at most 200 characters. A path is metadata. It is never part of a store key.
- **Alias**: a former path of one item. It resolves to that item until it is released (**reserved**). An alias is
  never the item's current path.
- **Version**: `n` (1, 2, …) of an item: a hash, a format, a size and a class. Version numbers are given once and
  never reused. An item has one **current** version.
- **Class**: `media` (bytes an origin may send once a live release lists them) or `private` (§8).
- **Epoch**: one lifetime of a store as the home of a journal (§2.2). Its id is `ep_` and 20 characters of the
  alphabet above, made once and never used again.

## 2. Store layout

| Key | Written | Holds |
| --- | --- | --- |
| `catalog/v1/epoch.json` | over the token read, by a fenced activation | which epoch is the truth (§2.2) |
| `catalog/v1/journal/<epoch>/<seq>.json` | create-only | one entry (§3): the commit point of its changes |
| `catalog/v1/journal/<epoch>/head.json` | over the token read, upward only | `{schema, epoch, seq, snapshot}`: a hint |
| `catalog/v1/snapshots/<seq>.json` | create-only | a snapshot manifest (§5) |
| `catalog/v1/snapshots/shards/<sha256>.json` | create-only | one shard of a snapshot, named by its own digest |
| `catalog/v1/quarantine/<seq>-<sha256>.json` | create-only | a late entry a storage move found (§2.3) |

`<seq>` is the sequence number in 12 decimal digits, zero-padded. Only `epoch.json` and `head.json` are ever
replaced in place; both are mutable keys of the store, and every other catalog key is write-once.

`head.json` is `{"schema": "catalog-head/1", "epoch", "seq", "snapshot"}`: the newest entry a writer knew of, and
the sequence of the newest snapshot (or `null`). It only says where to start reading: a reader goes on from it
until an entry is missing. It moves upward only. It is a hint of its own epoch only: a head whose schema is not
`catalog-head/1`, whose `epoch` is not the epoch of its key, or whose `seq` is not between that epoch's opening and
the last entry the reader found under it, is an integrity failure (§4.3). A head behind the journal inside that
range is not.

### 2.1 Canonical bytes and digests

- A record is stored as its **canonical JSON** (RFC 8785 as far as it applies): object keys sorted by UTF-16 code
  unit, no white space, strings as JSON writes them, encoded as UTF-8. A record holds strings, safe integers,
  booleans, `null`, arrays and plain objects, and nothing else: no fraction, no exponent.
- The **digest** of a record is `sha256:` and the lower-case hex SHA-256 of those bytes. The stored object of a
  create-only record is exactly those bytes, so the digest is also the hash of the object. The size of a record is
  the number of those bytes, not of characters.
- Times are UTC in the form `2026-01-05T09:00:00Z`, to the second: no fraction, no offset.

### 2.2 Epochs

A late write must never extend a journal. A request that a process sent before it died can still arrive after the
site moved to other storage, or moved back to an earlier copy. So a journal lives under an epoch, and every
storage switch, and the first use of a store, mints a new one.

- `epoch.json` is `{"schema": "catalog-epoch/1", "scope", "epoch", "generation", "previous", "opening"}`. It names
  the one epoch that is the truth (the **current** epoch), the epoch before it (`null` for the first) and
  `opening`, `{seq, entry}`: the sequence and the digest of that epoch's opening entry. `generation` grows by one
  each time the record is written. It is written last when a store becomes the home of the journal, by the writer
  that holds the switch, under the switch's lease, after the opening entry exists.
- The **opening** entry of an epoch is the first entry under it. It holds one change, `epoch.open` (§4.1), which
  names the epoch before it (`previous`) and that epoch's last entry (`last_seq`, `last_entry`): they equal the
  opening's own `seq - 1` and `prev`. The first opening of a journal is entry 1, with `previous: null`,
  `last_seq: 0` and `last_entry: null`. Sequence numbers go on across epochs.
- **Only `epoch.json` activates an epoch.** An opening is read only where `epoch.json` or the walk below names it.
  An opening found anywhere else on the reader's path (after the current epoch's opening, under the current epoch's
  keys) is an integrity failure, whatever epoch it names.
- **An opening is never void.** It is structural: its request must be fresh (no record of its id) and admissible
  (not expired, §3.2), and the state after it is in the epoch it opens. An opening whose request would be void is
  an integrity failure, so a store and its replay can never disagree on the current epoch. The writer of a switch
  makes a new request id for the opening.
- **Every entry is read at its own key.** An entry read at `catalog/v1/journal/<epoch>/<seq>.json` says that epoch
  and that sequence; one that says another, or that is not an entry, is an integrity failure. So `opening.seq` of
  `epoch.json` is the opening's own `seq`.
- The **authoritative chain** is found backwards from `epoch.json`: the current epoch's opening, at the key and
  with the digest `opening` names; then, under the opening's `previous` epoch, entry `last_seq` with the digest
  `last_entry`; then each entry before it under the same epoch, each with the digest the `prev` of the entry after
  it names, until an opening moves the walk to its own `previous`, down to entry 1. After the current epoch's
  opening, entries are read under the current epoch until one is missing.
- So a closed epoch is read **only up to the last entry its successor's opening names**, and only by the walk. A key
  that lands under a closed epoch later, and an epoch that `epoch.json` and the chain do not name (a switch that
  was interrupted before activation, or cancelled), are outside every reader's path, whatever they hold.
- An epoch appears once in a chain. An entry the walk needs that is missing, or whose digest is not the one the
  chain names, is an integrity failure.
- A reader that starts from a snapshot (§5) needs the chain only from the snapshot's anchor on: the anchor is the
  entry the walk reaches at the snapshot's `seq`, under the snapshot's epoch.

### 2.3 Storage moves

- A storage move treats `catalog/v1/journal/…` as a **protected class**: it never removes or replaces such a key in
  the target. The same digest at the same key is done. A different entry is copied to
  `catalog/v1/quarantine/<seq>-<hex of its digest>.json` and the move reports `STORAGE_MOVE_LATE_JOURNAL_ENTRY`;
  the new journal is the truth, and a request found there is answered from it.
- Before the switch, the target's copied history must equal the source's (same keys, same digests); a difference
  refuses the move (`STORAGE_MOVE_JOURNAL_DIVERGED`).
- The switch writes the new epoch's opening entry, then `epoch.json` (the activation). Mutable catalog keys are found
  by listing the `catalog/` prefix; `head.json` is copied as a mutable key.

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

- An entry has exactly these fields. `seq` starts at 1 and grows by one. `prev` is the digest of the entry before
  it, `null` for entry 1.
- `request.id` is `rq_`, the time of the request as `YYYYMMDDThhmmssZ`, `_` and 12 characters of the alphabet of
  §1. The caller makes it once and sends it again unchanged on every retry. `request.at` is the time in the id, in
  the form of §2.1, never the time of a retry. `request.by` is the principal.
- `request.payload` is the digest of `changes`. Two requests with one id and different payloads are different
  requests; the second is void (§4.2).
- `job` is `null`, or `{"id", "generation"}` of the long job the entry belongs to (**reserved**: a reader that knows
  no jobs stops at an entry with a job, §4.3).
- `changes` is a list of at least one change. They are applied together, in order, each on the state the change
  before it left, or not at all.

### 3.1 Committing

A writer commits a request under the scope's **guarded state lease**: the state lock whose every run first checks
the site's storage binding, and which a storage switch needs too for its final pass and fence. The lease is held
from step 1 to step 6, the reconciliation of an unknown outcome included, so a switch cannot fall between the write
and the check of its result.

1. Take the lease. Read `epoch.json`; the epoch it names must be the epoch the writer's binding names, else the
   writer is refused (`STORAGE_MOVED`). Bring the state to the newest entry `N` of that epoch (from `head.json` on,
   until an entry is missing).
2. If the request id is in the state already, go to step 5.
3. Check every change against the state at `N`, at the time of §3.2. A request that would be void is refused here
   and nothing is written.
4. Write entry `N+1` under the current epoch, create-only. The store answers created, already there, or no answer.
   **None of the three is the answer to the caller.** With no answer, read the key; when it is missing, write the
   same entry again.
5. **One answer path.** Replay up to the entry that now sits at `N+1` (or further) and look the request id up in the
   replayed state (§4.2). The first record of the id has this payload → answer its result: `applied`, or `void`
   with its reason. The id is there with another payload → `CATALOG_REQUEST_REUSED`, also when the two requests
   raced. The id is not there (another writer took `N+1`) → go to step 3.
6. Still inside the lease, check the binding and `epoch.json` again. If the storage was switched meanwhile, answer
   `STORAGE_MOVED`: the caller retries with the same request id on the new storage, where the new journal decides.
   An entry that landed late in the old storage is handled by §2.3.

`head.json` is moved afterwards, under the token read, and only upward. Losing that write loses nothing.

### 3.2 Request times

- **Journal time** is the latest `request.at` of the entries replayed so far, whatever their result.
- An entry is judged at the later of the journal time before it and its own `request.at`, in the check of step 3
  and in replay alike. So an entry written to an idle journal moves time by being written.
- An entry whose `request.at` is **more than** 24 hours behind that time is void (`request-expired`). Exactly 24
  hours behind is not.
- The API refuses, before step 1, a request whose id time is more than 24 hours before or more than 5 minutes after
  the accepting server's clock. A far-future time would otherwise move journal time and expire everyone else's
  requests; an old id refused this way can never be run a second time after its record was dropped (§4.2).
- Replay itself reads no clock.

## 4. Replay

The state of a scope is the result of applying the entries of its authoritative chain (§2.2) in order to the empty
state. Replay uses the entries and nothing else: no clock, no setting of the machine it runs on. Each entry is
first checked on its own, **completely** (§4.3): its fields, its request, its job and every change, before any
request record, expectation or path is looked at. Only then is it applied or found void.

Replay takes a chain that the store reader of §2.2 has already authenticated: found from `epoch.json`, each entry at
its own key, every epoch once. Replay itself checks each entry against the one before it (sequence, `prev`, scope,
and an opening against the epoch it closes), not against the whole history of epochs: that an epoch is never
opened twice is a rule of the chain, which the reader checks when it walks it.

```json
{
  "schema": "catalog-state/1",
  "scope": { "org": "default", "site": "example" },
  "epoch": "ep_0v3k8m2q7x1c5b9n4d6f",
  "seq": 9,
  "journal_time": "2026-01-06T08:20:00Z",
  "items": { "<id>": { "…": "§4.4" } },
  "requests": { "<request id>": { "seq": 3, "payload": "sha256:…", "result": "applied" } },
  "jobs": {}
}
```

### 4.1 Changes

Each change is listed with its fields, when it applies, and what it does:

- **`epoch.open`** `{previous, last_seq, last_entry}`: applies whenever it is in its place (§2.2). The state's
  epoch becomes the entry's.
- **`item.create`** `{item, kind, path, title, version}`: applies when the id is unused and the path is no item's
  path or alias. A new item at revision 1 with version 1.
- **`version.add`** `{item, expect, version}`: applies when the item has that revision and the version is of the
  item's kind. The next version number; the version becomes current.
- **`item.edit`** `{item, expect, set}`: applies when the item has that revision. Each key of `set` replaces what
  was there.
- **`item.move`** `{item, expect, to}`: applies when the item has that revision and `to` is neither its own path
  nor another item's path or alias. The old path becomes an alias; `to` is the path.

Rules of all changes:

- A change has exactly the fields listed for it and `op`. Changes are told apart by `op` among the names of this
  list only: a name that is not in it (also one such as `toString` or `constructor`) is unknown.
- Every change of an item adds one to its `rev`. `expect` is `{"rev": <n>}`: the revision the writer saw, so of two
  writers that started from the same revision one is refused.
- `set` holds at least one of `title` (a text), `tags` (a list of texts) and `fields`. `fields` holds only `alt`:
  one text, or a map from language to text. Other fields (`focus`, `credit`, `licence`, `dataset`) are
  **reserved**; a reader that meets one stops (§4.3).
- `tags` and `aliases` are kept sorted. A move onto one of the item's own aliases makes that alias the path and the
  old path an alias.
- A `version` in a change is `{sha256, ext, bytes, class}`: 64 lower-case hex, an extension without its dot, the
  size in bytes. Replay adds `n`, and `at` and `by` of the request.
- Reserved changes, with rules still to be written: `item.trash`, `item.restore`, `folder.move`, `origin.bind`,
  `version.prune`, `item.purge`, `alias.release`, `folder.restrict` and the `job.*` family. A reader that meets a
  change it does not know stops (§4.3).

**Kinds.** The kinds and their extensions are those of the engine's kinds registry (`src/files/kinds.ts`); the
class of a version follows from its kind alone:

| Kind | Extensions | Class |
| --- | --- | --- |
| `image` | `jpg`, `png`, `webp`, `gif`, `avif` | `private` |
| `audio` | `mp3` | `media` |
| `text` | `csv`, `json`, `txt` | `media` |
| `geojson` | `geojson` | `media` |
| `indexed` | `fwix` | `media` |

A version whose extension belongs to no kind, whose class is not the class of the kind its extension belongs to,
or, in `item.create`, whose extension is not of the item's kind, is malformed: no correct writer makes it, and a
reader stops (§4.3). It never becomes a version. A `version.add` of a well-formed version of another kind than the
item's is void (`kind-differs`).

### 4.2 Void entries

An entry is **void** when it is well formed and in its place, and one of these holds. It stays in the journal and
changes nothing but the request records, the sequence and journal time. The reasons are checked in this order;
the first that holds is the entry's reason.

| Reason | When |
| --- | --- |
| `request-reused` | the state already has a record of this request id |
| `request-expired` | `request.at` is more than 24 hours behind the time the entry is judged at (§3.2) |
| `unknown-item` | a change names an item that does not exist |
| `item-changed` | `expect.rev` is not the item's revision |
| `item-exists` | `item.create` names an id that exists |
| `name-taken` | the path of `item.create`, or the `to` of `item.move`, is another item's path or alias |
| `same-path` | `item.move` names the item's current path |
| `kind-differs` | `version.add` brings a version of another kind than the item's |

The changes are tried in order on a copy of the state; the first that does not hold gives the reason, and nothing of
the changes before it survives.

**Request records.** The state holds one record per request id:

```json
{ "seq": 3, "payload": "sha256:…", "result": "applied", "later": [{ "seq": 8, "payload": "sha256:…" }] }
```

- `result` is `applied` or `void`, with `reason` when void.
- **The first record of a request id stands.** A later entry with that id is void (`request-reused`) and is
  recorded **beside** the first, in `later`, in journal order, with its sequence and payload; the first record does
  not change otherwise. `later` is absent while there is none.
- A record has no scope of its own: the records are part of the state of one scope, and an entry of another scope
  is never replayed (§4.3).
- A state keeps the records of the last 48 hours of journal time at least, and every snapshot carries them. A
  request older than that is refused at admission anyway (§3.2).

### 4.3 Integrity failures

These are not void. They mean the entry is not part of this journal, or that this reader cannot read it:

- the record does not parse, has other fields than those of §3, or its `schema` is not `catalog-entry/1`;
- its scope is not the journal's;
- its `seq` is not the next one, or its `prev` is not the digest of the entry before it;
- `request.id` does not follow §3, `request.at` is not a time of §2.1, or it is not the time in the id;
- its `request.payload` is not the digest of its `changes`;
- it holds a change this reader does not know, a change with other fields than §4.1 lists for it, a reserved field,
  or a malformed version (§4.1);
- it has a `job` and this reader knows no jobs;
- it holds `epoch.open` beside other changes; or it opens an epoch that is not new, or does not continue the chain
  exactly (`previous`, `last_seq`, `last_entry`); or it is an opening whose request would be void; or the first
  entry of the journal is not an opening; or its epoch is not the state's and it is no opening;
- a field the contract gives as a text, a number or a map holds another JSON type: a reader never converts a value
  (an id given as a list of one text is not that text);
- an entry the chain of §2.2 needs is missing, is not the one the chain names, or says another epoch or sequence
  than its key; an opening is on the reader's path that `epoch.json` does not activate; or the head is not one of
  §2.

Because every entry is checked completely before it is judged, an entry that would also be void for its request or
its expectations is still an integrity failure.

**What stops.** Replay stops at the damaged entry; it is never skipped. Writes of the scope are refused until a
person has looked. Reads go on from the last good state, the state after the entry before it, and say so. Releases
are not affected: delivery never reads the catalog (§7).

### 4.4 Items

```json
{
  "id": "as_7k2m9x4q1c8v5b3n6d0f",
  "kind": "image",
  "path": "maneuvers/driver-left-arm",
  "title": "Arm signal — left turn",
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

- `state` is `active`; `trashed` is **reserved**.
- `origins` is **reserved** for where a source first showed the item.
- Facts that the bytes fix (dimensions, duration, the validation receipt) are not item fields. They stay with the
  bytes ([files-api.md](files-api.md), "Records in the site's store").

## 5. Snapshots

A snapshot is a shortcut for a replay, never a truth of its own.

- The **manifest** is `{"schema": "catalog-snapshot/1", "scope", "epoch", "seq", "entry", "state", "requires",
  "shards"}`, exactly these fields, stored at `catalog/v1/snapshots/<seq>.json`. `entry` is the digest of entry
  `seq`: the anchor. `state` is the digest of the state record after `seq`. `requires` is the sorted list of
  capabilities the journal up to `seq` needs of its reader (below). `shards` lists `{key, digest}` of every shard,
  in order, each exactly these two fields.
- A **shard** is `{"schema": "catalog-shard/1", "index", "of", "items"?, "meta"?}`, stored at
  `catalog/v1/snapshots/shards/<hex of its digest>.json`. `index` is its place in the manifest's list, `of` the
  length of that list. `items` maps ids to items; `meta` holds any of `requests`, `jobs` and `journal_time`.
- **How the state is cut.** Items, request records and jobs may be spread over any number of shards, each id in one
  shard only; a shard may hold no items and only `meta`. `journal_time` is in exactly one shard. The state a
  snapshot stands for is the state record put together from the manifest (`scope`, `epoch`, `seq`), the union of
  the shards' `items`, `requests` and `jobs`, and the one `journal_time`. Its digest is the same however the state
  was cut.

### 5.1 Capabilities

The state alone cannot tell an older reader that it would have stopped: a change it does not know can leave a
state it knows in every field (an `item.trash` of an item that does not exist is void and changes no item). So a
snapshot names what its journal needs:

- A **capability** is the name of a change (`item.create`, `item.trash`, …), or `job` for an entry that belongs to a
  job. Later features of the entry format add their own names.
- An entry needs the name of each of its changes, and `job` when it has one, **whatever its outcome**: a void entry
  needs them as much as an applied one.
- `requires` of a snapshot is the union of `requires` of the snapshot it was made from (none for a snapshot made
  from entry 1) and of what every entry after it needs. A requirement never leaves the list, also when the state it
  brought is gone.
- A reader refuses a snapshot that requires a capability it does not have. This reader has the changes of §4.1 and
  no jobs. A manifest with a field this reader does not know is refused too, so an extended manifest fails closed.

### 5.2 When a snapshot is used

A reader uses a snapshot only after all of these hold; a snapshot that fails one is **rejected**: it is skipped,
and the journal is replayed from an earlier snapshot or from entry 1.

- The manifest has exactly the fields above, of their types, and its key is the key of its `seq`; it is checked
  before any of its fields is used.
- Every capability it requires is one the reader has (§5.1).
- Its scope is the journal's; entry `seq` of the authoritative chain (§2.2) exists, is under the manifest's epoch,
  and has the digest `entry`.
- Every listed shard exists at a key that is the key of its listed digest, has that digest, and has its `index`
  and `of`. A shard whose values canonical JSON cannot write (a fraction, say) is a malformed snapshot.
- No item, request record or job is in two shards, and `journal_time` is in one shard.
- **The state put together is one a replay by this reader could make**, record by record, by the grammar of §3 and
  §4: each item filed under its own id of the scope, of a known kind, with a path, sorted aliases that are paths
  and never its own path, sorted text tags, a text title, only `fields.alt`, no origins, state `active`, a revision
  of at least 1, versions numbered from 1 in order, each of its kind's extensions and class with a digest, a size, a
  time and a principal, and a current version among them; one owner for every path and alias; each request record
  under a request id, `{seq, payload, result}` with `reason` exactly when `result` is `void` and a reason of §4.2,
  `seq` at most the snapshot's, and `later` rows in journal order after it; no jobs; a journal time of §2.1.
- The digest of the state put together is `state`.

A rejected snapshot is never an error of another kind: a malformed snapshot is rejected, not thrown at the reader
as something else. An error of the store itself (the store cannot be read) stays such an error, and an integrity
failure of the journal stays one (§4.3).

A snapshot is made from the snapshot before it and the entries after it, never from a cache or an index of the
state. A shard that no entry touched is kept by its digest. This check of the state is not a proof that it is the
replay of its journal; the anchor and the writer's replay answer for that, and the check keeps a reader from
working on a state it could never have made itself.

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

### 6.1 The source snapshot binding

A reference by path is resolved to an **id** when its source is synced, and the id is kept in the source snapshot:

- The manifest of a source snapshot (`source-snapshot/1`) gains the map `assets`: each name its pages use for an
  item (an authored reference, or a path a push of pages maps to an item) → `{"item", "ref", "origin"?}`: the id it
  resolved to, the reference as the author wrote it, and, **reserved**, where a source first showed the item.
- The map is part of the snapshot's identity. It is **absent** when a snapshot has no item reference, so the
  schema stays `source-snapshot/1` and every snapshot made before the catalog keeps its identity.
- At sync, the item must be `active`, of a kind the place takes, and of a kind and size the site's `files` setting
  takes.
- A path that is later given to another item does not change what a snapshot that was already selected names.
  A sync at which a reference whose text did not change would resolve to another item than in the selected snapshot
  (a path was freed and taken by another item) is refused (`CONTENT_ASSET_REBOUND`, naming both items): the author
  confirms by editing the reference.
- Usage is derived, never authoritative. The usage of a site release is the shared module's cache at
  `bindings/v1/assets/usage/<site release>.json`, rebuilt from the release's uses records whenever it is missing.
  The items that the selected snapshot of each source binds are recorded at `usage/v1/snapshots/<source>.json`,
  because a selection is local state that a server with an empty disk must be able to recover (**reserved**: its
  rules come with usage). Neither decides anything on its own.

## 7. Release bindings

### 7.1 The record

The bindings of a page are recorded by the shared bindings module (`src/bindings/`), as for entity bindings
([structured-content.md](structured-content.md) §6): in the content entry ([releases-delivery.md](releases-delivery.md)
§3.1), under the domain's own name, and in a private **uses record** that the entry names by digest. A page without
items has neither, so its entry and its digests are what they were.

`metadata.assets` of the content entry:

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
  "uses": "sha256:<digest of the uses record>"
}
```

The uses record `asset-uses/1`, stored create-only at `bindings/v1/assets/uses/<hex of its digest>.json`:

```json
{
  "schema": "asset-uses/1",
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

- `versions` is keyed by `<id>@<n>` and lists exactly the versions the uses bind. A page may bind two versions of
  one item; they are two rows.
- `uses` of the record has one row for each place the page names an item, in document order. Its bytes are its
  canonical JSON; they are what is stored, compared and digested. A stored object of other bytes is an integrity
  failure of the store.
- `occ` is the occurrence, in the grammar shared by every binding domain (2 to 4 segments of `a-z 0-9 _ -`, at most
  128 characters): `body:image:<n>` and `body:file:<n>` for references in running text (the Markdown of a block
  included), `n` counted from 1 in source order among the references of that use; `front:image` for the page field
  `image`; `block:<ordinal of the block>:<field>` for a block field. It is the key by which a later build finds
  the values of an earlier one.
- `as` is the reference as the author wrote it. `use` is `image` or `file`. `to` is the key of the bound version.
- `took` holds every value the page's HTML took from the item for this occurrence, as it was written into the HTML:
  `alt`, the item's text in the page's language, when the author wrote none; and for a link to a file `name`, the
  file name shown: the last segment of the authored reference and the version's extension, so a move that leaves
  the authored text in place (it resolves through the alias) leaves the name as it was. A value the page did not
  take is absent. Two uses of one version may differ.
- **Open:** `focus`. A focus point taken from the item belongs in `took`, but canonical JSON takes safe integers
  only, so its encoding (for example two integers per mille of width and height) is not fixed yet. No record holds
  `focus` until it is.

### 7.2 What an entry lists

- A version of class `media` is delivered: its key `media/<sha256>.<ext>` is in the entry's `media`. A data file
  that came from an item is also in `metadata.files`, under the name `asset:~<id>@<n>`, with the record of
  [releases-delivery.md](releases-delivery.md) §3.1 (`{sha256, ext, kind, type, bytes}`), so file limits and
  release views count it as they count any data file.
- A version of class `private` is never in `media` and never in `metadata.files`. For an image the entry lists the
  variants made from it, as today; the original is named only in `metadata.assets`.

### 7.3 Two identities

- **Source identity** (`source_digest`) answers "did the author change the page". It covers the page's own
  inputs, and for each reference its text and the id it resolved to.
- **Bindings digest** answers "would a build differ". It covers every binding of the entry, each domain under its
  own name: for assets, `versions` and the digest of the uses record.

- The source identity holds no version: replacing an item's bytes does not change it.
- The bindings digest is the digest of `{"assets": <metadata.assets>}` (with `entities` beside it when the page has
  both), computed by the shared module from the entry; it is not stored in its place. A changed `took` value
  changes the uses record, so its digest, so the bindings digest.

### 7.4 When a binding is made

- **Preview of a page.** Each reference's id → the item's current version → the binding. Each item is resolved
  **once per operation**; the prepared page, with its bindings, is part of the operation's prepared state.
- **Rebase, retry and recovery of that operation.** The prepared bindings are reused; nothing is resolved again.
- **Selected-page preview.** Pages kept from an earlier preview keep **their own** bindings, so one release may
  bind two versions of one item on two pages.
- **Publication of a reviewed preview** (`publish --expect`). Each page is built with the versions **and the
  `took` values** of the reviewed entry, read from the store and matched by `occ`, and is then compared with the
  reviewed entry. A change in the catalog after the review changes nothing of what goes live. An occurrence the
  reviewed entry does not have means the source changed: the publication is refused (`PUBLISH_PREVIEW_CHANGED`).
- **Publication without a preview.** Resolves as a preview does, once. This path is unreviewed.
- **Migration preview and its commit.** The preview resolves once and freezes its bindings in its entries; the
  commit carries them.
- **Full rollback.** The target's entries come back with their bindings; nothing is resolved, and the catalog is
  not changed: an item's current version stays the newer one.
- **Delivery.** Nothing.

- **The comparison of a reviewed publication.** Without new code waiting, the entry digests must be equal; they
  cover the bindings. With new code waiting, the `source_digest` **and** the bindings digest must be equal. It runs
  again before every live write, rebases and retries included.
- **Availability.** A build that cannot get a bound version's bytes, or whose uses record the store no longer has,
  is refused (`PUBLISH_BINDING_UNAVAILABLE`: preview the page again). It is checked before every live write: before
  every commit of a publication, before a migration commit copies anything, and in the recovery of an unknown commit
  before the identical commit is sent again.
- **Rollback is the exception.** A full rollback builds nothing: it serves the stored objects of the target
  release (bodies, image variants, data files) and reads no private original. It needs those stored objects and
  the uses records of the target's entries; it does not need the originals of image versions, which retention keeps
  for as long as a retained release binds them. Which entries a rollback changes is found by comparing the target's
  entries with live, never from the operation's own list of changed pages. How objects are claimed before a
  rollback, and what a missing object with or without a tombstone means, belong to collection, which does not exist
  yet.
- **Retention.** A uses record and the objects of a bound version are kept while any retained channel names them:
  the live release, each release in the restorable history, each preview, each operation that is not finished.
  A uses record that is missing makes the page's usage **unknown**, never empty.

## 8. Key classes

- **`media`**, at `media/<sha256>.<ext>`, is delivered as today, on each path by its own rule:
  - public HTTP, once a committed live release of the site lists the key
    ([releases-delivery.md](releases-delivery.md) §2.1);
  - preview and branch hosts, by the rules of that document (§3.4.1);
  - the read broker of a store of one site, by the key's shape; on a store an organisation shares, only a key the
    site's committed chain lists.
- **`private`**, at `private/<sha256>.<ext>`, is sent by the engine's authenticated API only, to a caller with
  `media.read` on the scope, after the check of §9.

- The class of a version follows its kind (§4.1): an `image` original is `private`; `audio`, `indexed`, `geojson`
  and `text` are `media`. Build inputs and other bytes that must never be public are `private`.
- No origin, no read broker, no preview or branch host and no public address reads a `private/` key, in any way of
  reading: whole, by range, for its headers or as a stream. This holds whatever the read mode of the site.
- A release never lists a `private/` key in `media`, and nothing that names bytes by hash alone (a batch check, a
  link to a file) can name one.
- The same bytes may exist in both classes. They are then two objects, on purpose.
- Derived private files have keys below `private/derived/` (**reserved**).

## 9. The access check

Every read or use of an item, by whatever way it is reached, passes one check:

`mayUse(grant, item, action)`, with `action` one of `read`, `write`.

- `item` is the item itself. A request that came by an alias, an old path or an id is resolved first; the name
  that was asked is never what is checked.
- `read` needs the permission `media.read`, `write` needs `media.write`, on a membership that covers the item's
  scope: the site of the request, in the organisation of that site. Both are given to people's roles only, like
  `files.read`; a CI key has neither, and generic `read` access does not give them.
- A change that touches two places (a move) is checked for both.
- It is called on every way to an item: the catalog's procedures, reads of bytes, lists and counts, a source that
  resolves a reference, and work that runs later on someone's behalf, which is checked again when it runs.

| Action | Needs |
| --- | --- |
| Get or list items, their usage, the tree, search, thumbnails | `read` |
| Read an original or a stored data file, by item and version | `read` |
| Create an item, add a version, move, edit | `write` |
| Trash, restore (**reserved**) | `write` |
| Purge, release an alias, prune versions (**reserved**) | an administrator of the scope |

- **Reserved**: rules for people and groups inside a scope (restricted folders), and the rights of the organisation
  library. They are added inside this check; no caller changes.

## 10. Golden vectors

`test/fixtures/media-catalog/` holds one small journal and what follows from it. `build.mjs` there writes them again
from their inputs, with the reference replay of `test/catalog/` and the shared bindings module. A vector of a record
is `{key, digest, bytes, record}`: its store key, the digest and the size in bytes of its canonical JSON.

- `journal.json`: nine entries of one epoch. The opening; a picture (its title has a non-ASCII character); a
  second version; an edit; a move; a `version.add` that is void (`item-changed`); a recording; a reused request
  id with another payload (`request-reused`); an entry of two changes whose second names no item
  (`unknown-item`), so neither applies.
- `state.json`: the state after entry 9, with its digest, the reused id's `later` row included.
- `snapshot.json`: the manifest of a snapshot after entry 9, with the capabilities it requires, and its one shard.
- `epochs.json`: the store after a move. `epoch.json`, the head, the opening of a second epoch at entry 10 and
  entry 11 under it, and a late entry 10 under the closed epoch; the chain a reader finds, and the digest of the
  state after it.
- `binding.json`: two pages. A picture shown twice (private: not in `media`) and a linked recording
  (deliverable: in `media` and `metadata.files`). For each, its `metadata`, the vector of its uses record at its
  key, and its bindings digest.

`test/catalog/vectors.test.js` checks the vectors. `replay-rules.test.js` and `store-rules.test.js` check the rules
around them: what stops a replay, each void reason, request times and the 24-hour boundary, key classes of
versions, values that are not of their JSON type, epochs (activation, openings that would be void, entries at
another key, an epoch opened twice), the head, and each way a snapshot is rejected: a capability this reader lacks
(also one whose state is gone), a malformed manifest or shard, and a state replay could not have made.

An implementation is held to these files: it serializes each record to the listed size and digest, finds the
listed chain in the store of `epochs.json`, replays the journal to the listed state, accepts the snapshot by the
rules of §5, and gives each page binding its uses record key and its bindings digest.
