# Media catalog: journal, release bindings, delivery authorization

Status: **draft.** Of this document the engine implements the key classes of §8 for image originals (stored at
`private/` by the files API, [files-api.md](files-api.md), "Originals"), and the journal of contract A in
`src/catalog` (§2–§5: the root, genesis, commit, adoption, request status and replay, for the four schemas of entries),
with the core procedures `media.*` of §11 over it, for files of every kind, and the browser sessions of §12, which send
still images only yet. Of contract B it implements references to pictures
(§6) and their release bindings (§7), from a preview to publication, migration and rollback. It is written first so
that the parts that follow are built against one text and one set of golden vectors (§10). A part marked **reserved**
is named here so that later work does not collide with it; its rules are not fixed yet. A part marked
**open** is a question that must be settled before the part that needs it is built.

The catalog gives names to files that the store already holds by hash. It is a layer of records above the store,
not a second store: bytes stay at `media/<sha256>.<ext>` ([files-api.md](files-api.md)) or at the private key of
§8, once. Three contracts make it up:

- **A. The catalog journal** (§2–§5; snapshots are reserved): an append-only list of changes in the store. An
  entry is created at the next sequence, and one conditional write of the root, which names the last committed
  entry, commits it. The state is what a replay of the journal gives; any index or database is a cache of it.
- **B. Release bindings** (§6–§7): content names an item; a release records the exact version it was built with
  and the values the page took from it. Delivery never reads the catalog.
- **C. Delivery authorization** (§8–§9): which stored bytes an origin may ever send, and the one access check
  every other read goes through.

Records are JSON. Keys of this document are relative to a store, as in
[releases-delivery.md](releases-delivery.md) §2.

## 1. Terms

- **Scope**: the owner of a catalog. `{"org": "<org>", "site": "<site>"}` is the files of one site;
  `{"org": "<org>", "library": true}` is the organisation library (**reserved**: its rights and its store are not
  fixed yet). Records stored on their own (entries, the root, genesis) name their scope; a record held in another
  takes the scope of the one that holds it (an item or a request record that of its state). A reader refuses a
  record of another scope.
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
- **Trash**: a state of an item (§4.4). An item in the trash keeps its id, its path, its aliases, its versions and their
  bytes; it takes no change but a restore, and no page may newly show it (§6.1). Putting it there removes nothing.
- **Class**: `media` (bytes an origin may send once a live release lists them) or `private` (§8).
- **Epoch**: one lifetime of a store as the home of a journal (§2.2). Its id is `ep_` and 20 characters of the
  alphabet above, made once and never used again.
- **Root**: `catalog/v1/epoch.json`, the one record of a journal that changes in place (§2.2). Its **tip** names the
  last committed entry by sequence and digest.
- **Candidate**: an entry stored at the sequence after the tip. It is committed when a write of the root names it
  as the tip; until then it is outside the journal (§3.1).
- **Genesis**: `catalog/v1/genesis.json`, written once: the epoch and the digest of entry 1 of the journal (§2.2).

## 2. Store layout

| Key | Written | Holds |
| --- | --- | --- |
| `catalog/v1/epoch.json` | create-only once, then over the token read | the root (§2.2): epoch, opening, tip |
| `catalog/v1/genesis.json` | create-only, once | the founding identity of the journal (§2.2) |
| `catalog/v1/journal/<epoch>/<seq>.json` | create-only | one entry (§3); committed once the root names it |
| `catalog/v1/snapshots/…` | — | **reserved** for snapshots (§5); nothing writes or reads it yet |
| `catalog/v1/quarantine/…` | — | **reserved** for storage moves (§2.4); nothing writes or reads it yet |

`<seq>` is the sequence number in 12 decimal digits, zero-padded, from 1 to 999,999,999,999; no key is ever built for
a sequence outside that range. Only the root is replaced in place; it is a mutable key of the store, and every other
catalog key is write-once. The key `catalog/v1/journal/<epoch>/head.json` of earlier drafts is gone: nothing writes
it, and a reader ignores whatever is stored there.

### 2.1 Canonical bytes and digests

- A record is stored as its **canonical JSON** (RFC 8785 as far as it applies): object keys sorted by UTF-16 code
  unit, no white space, strings as JSON writes them, encoded as UTF-8. A record holds strings, safe integers,
  booleans, `null`, arrays and plain objects, and nothing else: no fraction, no exponent.
- The **digest** of a record is `sha256:` and the lower-case hex SHA-256 of those bytes. The stored object of a
  create-only record is exactly those bytes, so the digest is also the hash of the object. The size of a record is
  the number of those bytes, not of characters.
- Times are UTC in the form `2026-01-05T09:00:00Z`, to the second: no fraction, no offset.

### 2.2 Epochs, the root and genesis

A late write must never extend a journal. A request that a process sent before it died can still arrive after the
site moved to other storage, or moved back to an earlier copy. So a journal lives under an epoch, and the first use
of a store mints one.

- The **opening** entry of an epoch is the first entry under it. It holds one change, `epoch.open` (§4.1), which
  names the epoch before it (`previous`) and that epoch's last entry (`last_seq`, `last_entry`): they equal the
  opening's own `seq - 1` and `prev`. The first opening of a journal is entry 1, with `previous: null`,
  `last_seq: 0` and `last_entry: null`. Sequence numbers go on across epochs.
- **An opening is never void.** It is structural: its request must be fresh (no record of its id) and admissible
  (not expired, §3.2), and the state after it is in the epoch it opens. An opening whose request would be void is
  an integrity failure, so a store and its replay can never disagree on the current epoch.
- **Every entry is read at its own key.** An entry read at `catalog/v1/journal/<epoch>/<seq>.json` says that epoch
  and that sequence; one that says another, or that is not an entry, is an integrity failure.

**The root** is `{"schema": "catalog-epoch/2", "scope", "epoch", "previous", "opening", "generation", "state",
"tip", "admin"}`, exactly these nine fields:

- `scope` as §1, the reader's scope; `epoch` an epoch id, the current epoch; `previous` an epoch id, or `null`
  exactly when `opening.seq` is 1;
- `opening` and `tip`, each `{seq, entry}`: a sequence of §2 and `sha256:` with 64 lower-case hex. `opening` names
  the current epoch's opening, `tip` the last committed entry; `opening.seq` is at most `tip.seq`;
- `generation` an integer from 1 to 2^53 − 1: every write of the root adds one;
- `state` a text, and `admin` `null` or an object.

A root is classified by these rules, in order; the first that holds decides:

1. it is not an object, or its `schema` is not a text: **damaged**;
2. its `schema` is `catalog-epoch/1`, or `catalog-epoch/<n>` with `n` above 2: **unsupported**
   (`CATALOG_ROOT_UNSUPPORTED`; the first version was never written by a released engine and is not migrated);
3. its `schema` is another text than `catalog-epoch/2`: **damaged**;
4. its fields or their types break the grammar above: **damaged**;
5. `state` is `active` and `admin` is `null`: **supported**;
6. `state` is `active` and `admin` is not `null`: **damaged**;
7. `state` is any other text and `admin` is an object: **unsupported**. The states `stopped`, `closing`, `moved` and
   `prepared` are **reserved** for administrative work on a journal;
8. `state` is another text and `admin` is `null`: **damaged**.

A reader does not read the chain of an unsupported root and does not write to it; that is no integrity failure.
Only engines that understand a scope's root schema may run against it.

A supported root keeps these **consistency rules**; a root that breaks one is an integrity failure:

- `tip.seq` equal to `opening.seq` means `tip.entry` equal to `opening.entry`;
- the entry at `opening` is an `epoch.open` whose `previous` is the root's, whose `last_seq` is `opening.seq − 1`
  and whose `last_entry` is the opening's own `prev`;
- `generation` is at least `tip.seq − opening.seq + 1` (every commit of the epoch added one);
- when `previous` is `null`, `generation` is at least `tip.seq`; a first-epoch root of generation 1 is the
  **founding root**, whose tip is its opening.

The history of administrative writes of the root (the reserved states) is not provable from it; a reader relies on
the root changing only by the catalog's own writes.

**Exhaustion.** A journal whose tip is at 999,999,999,999, or whose root is at generation 2^53 − 1, takes no more
commits: the request is refused before any entry is written (`CATALOG_JOURNAL_FULL`).

**Genesis** is `{"schema": "catalog-genesis/1", "scope", "epoch", "opening"}`, exactly these four fields: the scope of
§1, the epoch id of entry 1 and the digest of entry 1. It is written once, create-only, before the founding root
(§3.5). Beside a root, genesis must name entry 1 of the chain the root leads to; a root without genesis, or with
genesis of another scope, epoch or entry, is an integrity failure.

### 2.3 The chain

- The **authoritative chain** is found backwards from the root: the entry at the root's tip, with the digest
  `tip.entry`; then each entry before it under the same epoch, each with the digest the `prev` of the entry after it
  names, down to the opening the root names; under the opening's `previous` epoch, entry `last_seq` with the digest
  `last_entry`; and so on, each opening moving the walk to its own `previous`, down to entry 1.
- A key that the walk does not reach is outside every reader's path, whatever it holds: a candidate after the tip, an
  entry under a closed epoch above the last entry its successor's opening names, an epoch the chain does not name.
- An epoch appears once in a chain. An entry the walk needs that is missing, or whose digest is not the one the
  chain names, is an integrity failure.
- A reader always walks the chain back to entry 1 when it first reads a journal. That walk is what proves that every
  epoch appears once; no shortcut may skip it.

**A store without a root.** A reader that finds no root reads genesis, and reads the root again whenever it finds
another key present, before it decides:

| Found | Result |
| --- | --- |
| no root, no genesis | no journal yet: the empty state |
| no root; genesis valid; its opening valid in context (below); no entry 2 | a bootstrap that stopped: empty state |
| no root; genesis damaged, or its opening missing, damaged or not accepted in context | integrity failure |
| no root; genesis valid; entry 2 of its epoch present | integrity failure (a root that existed is gone) |
| no root, after this process read one | integrity failure |

The opening is valid in context when it has genesis's digest and replay on the empty state accepts it as entry 1. A
read never writes, so neither a read nor a status (§3.6) finishes a bootstrap.

### 2.4 Storage moves

A storage move of a site whose store holds a catalog is **not supported yet**: its rules (the journal keys as a
protected class, the epoch a switch opens, what a late entry in the old storage means) come with a later amendment.
Until then a move is refused (`STORAGE_MOVE_CATALOG`) when the site's current storage holds a root or genesis: the
plan names the problem; acceptance checks before its slow checks and again right before the move is recorded; a retry
of the move's request or a resume of a move whose switch could still happen checks again; and the run itself checks
under the site's locks right before its last pass and its fence, and fails the move there. Whether the switch happened
is read from the site itself, not from the move's state: a move whose state binding names the new storage (fenced) or
whose site entry does (committed), its checkpoint recorded or not, and a move that failed after its switch (in its
sweep, say) go on to their recovery whatever the storage holds.

**The write fence.** Every write of a catalog runs inside the site's state lease with the site's binding checked there,
as every other writer of a site's storage does. The engine has one way to a commit, and it takes the lease. The lease is
given back only after every call the write made through its writer has ended, also one that the write did not wait for
because it failed or was in a hurry; no further call is taken meanwhile. A server that serves one site from several
processes gives them one state folder. The move's last check, its last pass, its fence and its commit hold the same
lease. So:

- a write that comes first ends before the move's last check, which then finds the journal: the move fails and the site
  stays;
- a write that comes after the fence, also from a process with older settings, finds the binding naming other storage:
  it is refused before anything is sent (`STORAGE_MOVED`, `submitted: false`), whatever it meets at the storage it left:
  a state bound to this site on other storage than the settings name is a move. A state of another site, a damaged
  binding and a site that is not bound keep errors of their own. The same request sent again, with the site's settings
  read again, is applied on the new storage;
- a writer that dies in the lease is a dead holder, whose lease the move takes over. What it had sent may still land
  later, as may a write abandoned at its deadline. A founding root is sent only once genesis is known to be stored,
  and the last check sees genesis; so only an opening or genesis of a bootstrap without a root can land after the
  switch. Such a key stays in the old storage and never meets the journal the site may have founded on its new one.

**Protected keys.** No step of a move reads, records, copies, compares or removes a key below `catalog/v1/`: not the
listing passes, the copy, the check, the sweep, a resume (a row of such a key in the ledger of an earlier version is
dropped as the run starts), a cancel, nor the removal of the old copy. A bucket's listing sends these keys with the
others; they are dropped before a step sees them. Beside that, the only looks at them are the checks above for a root or
genesis, and whether a storage holds any such key: a storage without the site's binding that holds one is not an empty
target, and a folder that holds one is not removed whole. So cancelling a move or removing an old copy can leave such
keys behind. They stay on purpose: genesis names its opening, and a genesis that lands after its opening was removed
would damage the catalog founded there later. A site that moves back to that storage goes on from them (§3.5).

**Storage resets.** A reset empties a storage and uses the same keys again, so a write of the old catalog that its
writer gave up waiting for could land among the records of the new one, and no wait bounds that. A reset is therefore
refused (`RESET_STORAGE_CATALOG`) for a storage that holds any key below `catalog/v1/`, and for one in which a
founding was ever begun: before the first write of a bootstrap the engine records the storage in the site's state
database, under the lease, and never takes the record back. The reset checks when it is asked for and again under the
lease before its first step.

The other direction, a delete of the reset that lands late, is closed by the drain of stopped deletes
(`src/operations/storage-move/drain.ts`), as for a cancelled move: a reset that goes on from one that stopped while it
emptied the storage first waits until deletes of the stopped one can no longer land (the deadline of a delete and a
margin, one minute in all), and only then deletes, binds the site and lets it be written. Until the reset has emptied
the storage, nothing else binds the site: a first code release and an adoption are refused (`SITE_RESET_UNFINISHED`).
The bound is an assumption about the storage service, which none promises: that it applies no delete later than the
margin after its client gave up. A reset of a site with a catalog needs a journal that names the lifetime of its storage
in its keys; that is **reserved**.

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

- An entry has exactly these fields. `schema` is `catalog-entry/1`, `/2`, `/3` or `/4` (below). `seq` starts at 1 and
  grows by one. `prev` is the digest of the entry before it, `null` for entry 1.
- `request.id` is `rq_`, the time of the request as `YYYYMMDDThhmmssZ`, `_` and 12 characters of the alphabet of
  §1. The caller makes it once and sends it again unchanged on every retry. `request.at` is the time in the id, in
  the form of §2.1, never the time of a retry. `request.by` is the principal.
- `request.payload` is the digest of `changes`. Two requests with one id and different payloads are different
  requests; the second is void (§4.2).
- `job` is `null`, or `{"id", "generation"}` of the long job the entry belongs to (**reserved**: a reader that knows
  no jobs stops at an entry with a job, §4.3).
- `changes` is a list of at least one change. They are applied together, in order, each on the state the change
  before it left, or not at all.

**Four schemas.** An entry is read by the rules of its own schema; a chain may hold all of them, in any order.

- The rules of `catalog-entry/1` are **frozen**: its changes (`epoch.open`, `item.create`, `version.add`, `item.edit`,
  `item.move`), their fields and its table of kinds (§4.1). A new format never enters that table. What is malformed in
  an entry of `/1` stays so, also when `/2` has it.
- `catalog-entry/2` has every change of `/1`, with the same fields and the same meaning, and adds `item.trash`,
  `item.restore` and the kind `file`. It is **frozen** as `/1` is, with a table of kinds of its own.
- `catalog-entry/3` has every change of `/2`, with the same fields and the same meaning, and adds the kind `video`. It
  is **frozen** too.
- `catalog-entry/4` has every change of `/3`, with the same fields and the same meaning, and adds `svg` to the
  extensions of the kind `image` (§8.3). A further addition needs a further schema.
- **A writer uses the first of them that can say all changes of the entry.** So `/4` is written only for an entry that
  brings a version that is an SVG picture, and `/3` only for one that creates a video or adds a version of one. A new
  title, tags or name of a video are `/1`, and its trash and its restore `/2`, as for every item: what the item is
  decides nothing. The schema is a function of the changes, so an entry stays a function of its request and its place
  (§3.1, step 6): two engines, one of which was not upgraded yet, make the same bytes for one request, and either can
  finish what the other began.
- An engine that knows only the earlier schemas works on a catalog as before until the first entry of a later one. That
  entry it cannot read, also when it is only a candidate after the tip (§3.1): it refuses the catalog as an integrity
  failure (§4.3), so it neither skips the entry nor writes after it, and serves the catalog again only once it is
  upgraded. Published pages are not affected (§7).
- There is no way back: no later change, such as the trash of the video, takes the entry out of the chain. So every
  engine that writes a site is updated before its `files.allow` names `video`, which is what lets one in (§8.2). No
  setting lets in the first SVG picture, as none does the first trash: the engines are updated before.
- A candidate of any schema is adopted by the same rules (§3.1).

### 3.1 Committing

Entries are created create-only, and the root, the one mutable record, decides which of them are committed. A writer
writes only at the sequence after the tip of a root it read; the committed journal is the chain walked back from the
tip (§2.3). A commit runs in the process's queue of the scope (§5), under the deadlines of §3.4:

1. **Root.** Read the root and judge it (§2.2, §5): no root starts a bootstrap (§3.5). Keep its token, its epoch `E`
   and its tip `(T, d)`.
2. **Catch up.** Bring the state to entry `T` of the chain (§5).
3. **Record.** When the state holds a first record of the request id: with the request's payload, answer it; with
   another payload, `CATALOG_REQUEST_REUSED`.
4. **Room.** A journal at its last sequence or generation refuses the request (§2.2).
5. **Preflight.** Judge the request as the next entry, on the state at `T` and at the time of §3.2. A request that
   would be void is refused here, and nothing is written. A caller's own decision on the state (§11: a duplicate, an
   item that is as asked already, the right to a path) is part of this step: it is made on the state at `T`, and again
   in every round whose `T` is another one, so also after an adoption.
6. **Candidate.** Build the entry `C` at `(E, T + 1)` with `prev = d`: its bytes are a function of the request, the
   scope, `E`, `T + 1` and `d` only. Write it create-only.
7. **Commit.** Write the root over the token of step 1, with the tip `(T + 1, digest of the candidate)` and the
   generation plus one. Only a write over the token of the root the decision was made on can succeed.
8. **Answer.** After every root write that succeeded: the new root is the one the process accepted, the committed
   entry is applied, and the request id is looked up before any other store call. Its first record answers; with no
   record (another request took the tip) the commit goes back to step 1.

**Adoption.** When the candidate write finds the key taken, the writer reads it. Its own bytes are committed in step
7. Another entry at `(E, T + 1)` is a candidate another writer left: it is committed in step 7 when it is a valid
entry of the root's scope with `prev = d`, within the writer limits (§3.3), and full replay on the state at `T`
accepts it (it applies or is void). Anything else there is an integrity failure. So a writer that died between its
two writes is completed by the next one, with the result its own writer computed; a candidate is never cancelled.
The final reconciliation of §3.4 never adopts.

### 3.2 Request times

- **Journal time** is the latest `request.at` of the entries replayed so far, whatever their result.
- An entry is judged at the later of the journal time before it and its own `request.at`, in the preflight of §3.1
  and in replay alike. So an entry written to an idle journal moves time by being written.
- An entry whose `request.at` is **more than** 24 hours behind that time is void (`request-expired`). Exactly 24
  hours behind is not.
- Admission refuses, before §3.1 begins, a request whose id time is more than 24 hours before or more than 5
  minutes after the accepting server's clock (§3.3). A far-future time would otherwise move journal time and expire
  everyone else's requests; an old id refused this way can never be run a second time after its record was dropped
  (§4.2).
- Replay itself reads no clock.

### 3.3 Admission and the writer limits

A request is admitted before any store call and before it waits for its turn, in this order:

1. **Shape.** It is `{id, by, changes}`: an id of §3, a principal (a non-empty text), and a list of **1 to 2,000**
   changes, each with exactly the fields of its `op` (§4.1); `epoch.open` and the reserved changes are refused. It
   nests at most 32 levels deep. Failures: `CATALOG_REQUEST_INVALID`, or `CATALOG_TOO_MANY_CHANGES` above 2,000.
2. **Copy.** The engine keeps its own canonical copy; a caller that changes its request object later changes nothing.
3. **Time.** §3.2: `CATALOG_REQUEST_EXPIRED`, `CATALOG_REQUEST_AHEAD`.
4. **Payload.** The digest of the canonical changes.
5. **Size.** The entry with the real scope, request and changes, and the longest epoch id, sequence and digest
   (`ep_` and 20 characters, 999,999,999,999, `sha256:` and 64 characters), is at most **1,048,576** canonical bytes;
   so is every entry of the request, wherever it lands. Otherwise `CATALOG_REQUEST_TOO_LARGE`.

Admission failures are the caller's: nothing was written, and they say nothing about the store. A refusal is judged
again when the request is sent again. A candidate another
writer left is adopted only within the same limits (2,000 changes, 32 levels, the same size computed from its own
fields). A reader still replays a committed entry of any length.

### 3.4 Outcomes

A commit call tells the caller what it may **itself** have done. It counts its own attempts: each create of a
candidate, and each root write that would commit a candidate of the caller's request (its id and payload, whoever
the principal), from just before it is sent. An attempt stays until something proves it installed or committed
nothing: a create answered `exists` or certainly not applied; a root write answered `precondition_failed` or certainly
not applied; the committed chain at its sequence known to hold another entry, or a read of its key finding other
bytes. A write abandoned at its deadline, answered ambiguously, or answered by a store that broke its capability (an S3
answer without an ETag) stays.

- A root read with the very bytes of a root this call proposed proves that the candidate it names is committed, whenever
  it is read (in the recheck after the write, a later round or the reconciliation) and whatever the write was answered,
  also when the deadline came before it was sent: a writer that adopted the same candidate writes the same root. The
  entry is the call's own candidate or one it adopted; it is applied from memory, as after an answered write (step 8),
  as soon as the root is read: before any other store call and before the deadline is looked at again. This is
  evidence, not an attempt: it changes nothing of `submitted`.
- `submitted: maybe`: an attempt of this call is left; it may have installed or committed an entry of the request.
- `submitted: false`: no attempt is left. It says nothing about other calls with the same request; its status (§3.6)
  does.
- A candidate of the request seen at the tip without an attempt of this call is an observation, `pending`, not an
  attempt.
- Once a call has seen the first record of its request id, that record is its answer, whatever happens later. The
  call keeps it, with what settled its attempts, in one ledger of its own: taken from the state the process had
  authenticated when the call took the queue, or from an entry applied as committed while the call runs (by
  readiness, a catch-up, a cold replay as it applies, a bootstrap that follows another writer, the reconciliation or
  its own root write). A dropped replay, a deadline, a halt or the reconciliation never removes it, and every way the
  call ends (its answer, `CATALOG_BUSY`, a halt, readiness) reads it there. A halt that latches the scope still
  latches it.

The answers:

| Answer | Meaning |
| --- | --- |
| `applied`, `void` (with its reason) | the first record of the request id, committed; a retry gives the same |
| `CATALOG_REQUEST_REUSED` | the first record of the id has another payload: committed |
| refusals (`CATALOG_ITEM_CHANGED`, …), `CATALOG_JOURNAL_FULL`, admission failures | not committed |
| `STORE_UNAVAILABLE`, `STORE_UNSUPPORTED`, `CATALOG_INTEGRITY` | unknown, with `submitted` |
| `CATALOG_ROOT_UNSUPPORTED`, `CATALOG_ROOT_CHANGED` | unknown, with `submitted` |
| `CATALOG_BUSY` | no definite answer in time; `submitted`, and `pending` when it saw its candidate |

**Retries and deadlines.** Time is kept on a monotonic clock, which never decides what is committed. A commit has an
absolute deadline 30 seconds after it was queued, and an ordinary deadline 3 seconds before it. Ordinary work (rounds,
adoption, bootstrap, retries, waits) runs only before the ordinary deadline, and each store call and wait in it ends
by then; a call still running is abandoned, and a write abandoned so may still land. An unknown read, a lost reply or
an unchanged root after a lost reply is sent again at most 3 times; then the round starts again, after a full-jitter
backoff from 50 ms doubling to 2 s. A round lost to another writer (the root moved) counts against a bound of 100. A
commit that does not reach the front of the queue by its ordinary deadline is removed from it: it never runs, and
answers `CATALOG_BUSY` with `submitted: false`.

A replay checks its deadline every 1,024 entries it applies, and stops there. A read waits for a turn of the scope's
read limit no longer than its own deadline, and a walk or catch-up that stops abandons its reads in flight, so their
turns go to the next reader at once. What a commit learns of its own request while it applies entries (its first
record, and which of its attempts the committed chain settled) it keeps in its ledger, also when the state it applied
them to is dropped later. A store whose calls block the process
(the filesystem store runs SQLite synchronously) can overrun a deadline by the length of one call; a deadline of the
engine bounds the calls it waits for, not the store's own work.

**No fairness between writers.** Writers of one scope are not served in turn: one that keeps committing can make
another lose its rounds until that one answers `CATALOG_BUSY`. A busy answer is no outcome; sending the same request
again, with its id, applies it at most once.

**Final reconciliation.** At the ordinary deadline, or at once when the lost-round bound is reached, a commit still
holding the queue reconciles, read-only, until 3 seconds later and never past its absolute deadline: it reads the
root, catches up, looks the id up, and reads the keys of its own unresolved attempts. The first row that holds
answers:

1. a first record of the id: its answer, or `CATALOG_REQUEST_REUSED`;
2. an integrity failure, or a store that broke its capability: that error, with `submitted`;
3. an unsupported root, or a root of another epoch than the process read: that error, with `submitted`;
4. a candidate of the request at the tip, in a key of its own attempts: `CATALOG_BUSY`, `submitted: maybe`, `pending`;
5. otherwise `CATALOG_BUSY`, with `submitted` as the attempts give it; also with no root, or when a read is not
   answered or the time runs out.

Errors take precedence in this order: a known first record, then a store that broke its capability, then an
integrity failure, then an unsupported or changed root, then an unavailable store. Reaching a deadline or the
lost-round bound redirects only unfinished work to the reconciliation; it never replaces an answer already found.

### 3.5 Bootstrap

Only a commit founds a journal, for a request that preflight on the empty state does not refuse; a read, a status
or a reconciliation never does. With no root and no genesis:

1. A new random epoch `E1` and its opening at `(E1, 1)`, with a fresh request id at the time of the triggering
   request and its principal, checked by replay on the empty state, written create-only. Other bytes there are an
   integrity failure (the epoch is new).
2. Genesis `{scope, E1, digest of the opening}`, create-only. When another writer created genesis first, its identity
   holds and the commit goes on with it; the opening of the loser is outside every path.
3. The opening genesis names is read and checked as the table of §2.3 says.
4. The founding root, create-only: generation 1, `active`, `previous: null`, opening and tip `(1, digest)`, `admin:
   null`; its bytes are a function of genesis. Equal bytes already there count as written; other bytes are read as a
   root (another writer founded it and went on).

With genesis and no root (a bootstrap that stopped), the commit goes on at step 3, then reads entry 2 of genesis's
epoch: a present entry 2 with no root after reading the root again is an integrity failure; otherwise step 4. A
bootstrap never writes the request's own entry, so a failed bootstrap answers `submitted: false`; the request is
committed by the round after it.

### 3.6 Request status

The status of a request id and payload digest is read-only, never bootstraps, and is not bound by the 24-hour window.
Asked without a payload, it answers for whatever payload the id was sent with, and never `reused`. It observes two
things in one call: the committed prefix at a root it reads (the answer names that root's epoch, tip and generation),
and, only when that prefix holds no first record of the id and a sequence is left after its tip, the key after the
tip.

| Status | When |
| --- | --- |
| `applied`, `void` (seq) | the first record of the id at the root has this payload |
| `reused` (seq) | the first record of the id at the root has another payload |
| `pending` (seq) | no record; after the tip, a candidate of this id and payload that a writer would adopt |
| `unknown` | no record; that key is missing or holds another request's candidate, or no sequence is left |
| `uninitialized` | no root; `bootstrap: none` or `incomplete` (§2.3) |

`pending` and `unknown` are observations, not promises: a pending candidate commits when any writer adopts it, also
after its caller gave up. A candidate there that a writer would not adopt (damaged, over the writer limits, not
accepted on the state at the tip) is an integrity failure. An unanswered read is `STORE_UNAVAILABLE`.

## 4. Replay

The state of a scope is the result of applying the entries of its authoritative chain (§2.3) in order to the empty
state. Replay uses the entries and nothing else: no clock, no setting of the machine it runs on. Each entry is
first checked on its own, **completely** (§4.3): its fields, its request, its job and every change, before any
request record, expectation or path is looked at. Only then is it applied or found void.

Replay takes a chain that the store reader of §2.3 has already authenticated: found from the root, each entry at its
own key, every epoch once. Replay itself checks each entry against the one before it (sequence, `prev`, scope,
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
- **`item.trash`** `{item, expect}` (`/2`): applies when the item has that revision and is `active`. It becomes
  `trashed`, with the time and the principal of the request.
- **`item.restore`** `{item, expect}` (`/2`): applies when the item has that revision and is `trashed`. It becomes
  `active`.

Rules of all changes:

- A change has exactly the fields listed for it and `op`. Changes are told apart by `op` among the names of this
  list only: a name that is not in it (also one such as `toString` or `constructor`) is unknown. A change of `/2` in an
  entry of `/1` is unknown there.
- `version.add`, `item.edit` and `item.move` apply only to an `active` item. The path and the aliases of an item in the
  trash stay its own, so no other item takes them, and nothing can be in the way of its restore.
- Where pages show an item is no part of replay: a trash is refused for them before it is written (§11), and one that is
  written applies whatever was published since.
- Every change of an item adds one to its `rev`. `expect` is `{"rev": <n>}`: the revision the writer saw, so of two
  writers that started from the same revision one is refused.
- `set` holds at least one of `title` (a text), `tags` (a list of texts) and `fields`. `fields` holds only `alt`:
  one text, or a map from language to text. Other fields (`focus`, `credit`, `licence`, `dataset`) are
  **reserved**; a reader that meets one stops (§4.3).
- `tags` are kept sorted, duplicates included: an edit with `["winter", "road", "winter"]` gives
  `["road", "winter", "winter"]`. `aliases` are a set, kept sorted. A move onto one of the item's own aliases makes
  that alias the path and the old path an alias.
- A `version` in a change is `{sha256, ext, bytes, class}`: 64 lower-case hex, an extension without its dot, the
  size in bytes. Replay adds `n`, and `at` and `by` of the request. A version of the kind `file` has a fifth field,
  `original`: the extension the author's file had, `[a-z0-9]{1,16}`, or `bin` for one that has none or another. It is
  shown, filtered by and used in the name of a download; it decides nothing else. No other version has the field.
- Reserved changes, with rules still to be written: `folder.move`, `origin.bind`, `version.prune`, `item.purge`,
  `alias.release`, `folder.restrict` and the `job.*` family. A reader that meets a change it does not know stops
  (§4.3).

**Kinds.** The class of a version follows from its kind alone. The first five kinds, with exactly these extensions, are
those of `/1`, and each later schema has those before it; `svg` is an extension of `image` in `/4` alone; the table is
part of the journal's format and is not made from the engine's kinds registry (`src/files/kinds.ts`), which may grow.

| Kind | Extensions | Class | Schema |
| --- | --- | --- | --- |
| `image` | `jpg`, `png`, `webp`, `gif`, `avif`; in `/4` also `svg` | `private` | `/1`, `/2`, `/3`, `/4` |
| `audio` | `mp3` | `media` | `/1`, `/2`, `/3`, `/4` |
| `text` | `csv`, `json`, `txt` | `media` | `/1`, `/2`, `/3`, `/4` |
| `geojson` | `geojson` | `media` | `/1`, `/2`, `/3`, `/4` |
| `indexed` | `fwix` | `media` | `/1`, `/2`, `/3`, `/4` |
| `file` | `fwdl` | `media` | `/2`, `/3`, `/4` |
| `video` | `mp4` | `media` | `/3`, `/4` |

`fwdl` ("opaque download") is a format of storage, not of the file: bytes that nobody checked and that are only ever
downloaded (§8.1). It belongs to `file` alone and never to another kind. When an extension gets a kind of its own later,
items made before stay of the kind `file`: so an MP4 file that was added before there was the kind `video` is a
download, under its name and with its links, and takes further versions of the kind `file` only (§8.2). The same is
true of an SVG file that was added as a download. Pages show items
of the kind `image` and link those of every other (§6).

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
| `item-trashed` | `version.add`, `item.edit` or `item.move` names an item that is in the trash |
| `item-exists` | `item.create` names an id that exists |
| `name-taken` | the path of `item.create`, or the `to` of `item.move`, is another item's path or alias |
| `same-path` | `item.move` names the item's current path |
| `kind-differs` | `version.add` brings a version of another kind than the item's |
| `same-state` | `item.trash` names an item that is in the trash, or `item.restore` one that is not |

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
- A state keeps the records of the last 48 hours of journal time at least. A request older than that is refused at
  admission anyway (§3.2). A journal of `catalog-epoch/2` keeps every record for its whole life; 48 hours stays the
  minimum for later formats.

### 4.3 Integrity failures

These are not void. They mean the entry is not part of this journal, or that this reader cannot read it:

- the record does not parse, holds a value canonical JSON cannot write (a fraction, say), has other fields than those
  of §3, or its `schema` is none of `catalog-entry/1`, `/2`, `/3` and `/4`; it nests deeper than 32 levels, or is not
  stored as its canonical bytes; the same holds for the root and genesis (§2.2), whose fields are checked before they
  are compared, digested or used to build a key; and an opening on the chain whose `previous` is not an epoch id, or is
  `null` anywhere but entry 1, stops the walk before any key is built from it;
- its scope is not the journal's;
- its `seq` is not the next one, or its `prev` is not the digest of the entry before it;
- `request.id` does not follow §3, `request.at` is not a time of §2.1, or it is not the time in the id;
- its `request.payload` is not the digest of its `changes`;
- it holds a change its schema does not have, a change with other fields than §4.1 lists for it, a reserved field,
  or a version that is malformed by the table of its schema (§4.1);
- it has a `job` and this reader knows no jobs;
- it holds `epoch.open` beside other changes; or it opens an epoch that is not new, or does not continue the chain
  exactly (`previous`, `last_seq`, `last_entry`); or it is an opening whose request would be void; or the first
  entry of the journal is not an opening; or its epoch is not the state's and it is no opening;
- a field the contract gives as a text, a number or a map holds another JSON type: a reader never converts a value
  (an id given as a list of one text is not that text);
- an entry the chain of §2.3 needs is missing, is not the one the chain names, or says another epoch or sequence
  than its key; a root that breaks a consistency rule of §2.2; genesis that does not name entry 1; a store without a
  root that the table of §2.3 calls an integrity failure; a candidate after the tip that a writer must adopt and
  cannot (§3.1); or a store that reports damage of its own bytes.

Because every entry is checked completely before it is judged, an entry that would also be void for its request or
its expectations is still an integrity failure.

**What stops.** Replay stops at the damaged entry; it is never skipped. A process that finds an integrity failure
answers `CATALOG_INTEGRITY` and refuses every read, status and commit of the scope until it is restarted (§5); so does
a process that finds an unsupported root, a root of another epoch than it read, or a store that broke its capability,
each with its own error. Nothing is recorded in the store: a durable stop that every process obeys, and reads that go
on from the last good state, are **reserved**. Releases are not affected: delivery never reads the catalog (§7).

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

- `state` is `active` or `trashed`. An item in the trash also has `trashed`, `{"at", "by"}`: when it was put there, and
  by whom. An active item has no such field, also after a restore.
- `origins` is **reserved** for where a source first showed the item.
- Facts that the bytes fix (dimensions, duration, the validation receipt) are not item fields. They stay with the
  bytes ([files-api.md](files-api.md), "Records in the site's store").

## 5. What a process keeps, and snapshots (reserved)

The state of a scope is **only** the replay of its authenticated chain (§2.3) from entry 1 (§4). This contract defines
no snapshot: no manifest, no shard and no way for a reader to take a state it did not replay itself. The keys
`catalog/v1/snapshots/…` are reserved for it.

A process may keep what it replayed, but only as a cache of the replay. It keeps, for each place in a store and each
scope it serves: the last root it accepted (its bytes and token), the state it authenticated and applied through that
root's tip, whether it checked genesis, and a latch. Every handle of the process that reaches the same place shares
them: two S3 handles whose objects have one URL (the place is computed from the very URL the transport builds: the
endpoint's origin, scheme and host in lower case and a default port dropped, then the path of the bucket's URL and the
prefixes of views over it, each segment percent-encoded as a request carries it; so an endpoint that names the bucket
and a bucket that names the prefix are one place, and a `/` encoded inside a bucket name is not a segment break; an
endpoint with more than one spelling, such as a space, an escape, an empty or dot segment, a query or a fragment, is
refused when the store is made), two views of a store with one
prefix, two handles of one folder (compared by its real path; a folder not made yet by the real path of its nearest
existing parent). A prefix with a `.` or `..` segment is refused: it would name another place than it says. Reads,
statuses and commits of one place and scope run one after the other in the process (one queue), and callers get
copies of the state. Any number of processes, on any number of machines, may serve one
catalog: each commit is decided by the conditional write of the root.

- **Accepting a root.** A root the process wrote, or one that continues the last it accepted, is accepted at once,
  before the next store call. A process with no root accepts one only once its walk (§2.3) has authenticated its
  chain.
- **Continuing a root.** A newly read root continues the last accepted one when its scope, previous epoch, opening and
  state are the same, its generation moved by as many as its tip, never back, and an equal generation has identical
  bytes. A root of another epoch is `CATALOG_ROOT_CHANGED`; anything else is an integrity failure. This is exact for
  the commits of active roots; administrative writes (the reserved states) are not judged by it.
- **Catching up.** A state behind the root's tip reads the entries after it, authenticates the whole suffix (each
  `prev` the entry before it, the last the tip), and only then applies it. A read that fails leaves the state as it
  was; an application that fails drops it, and the next call replays from entry 1. A state ahead of the tip, or at
  the tip with another digest, is an integrity failure.
- **One rule of validators.** A root read, or acknowledged as written, whose token is the token of the root the
  process accepted but whose bytes are other is `STORE_UNSUPPORTED`: the store broke strong validators and can no
  longer be trusted to refuse a write over an older root. It is checked before anything else is judged of that root
  (damage, its schema, its consistency, its lineage, whether it is the root a write proposed), on every path that
  reads one: a read, a status, a commit's rounds, the recheck after a root write without an answer and the
  reconciliation. A first record the call already holds still comes first (§3.4).
- **What a read gives.** The state at the tip of the root just read, never a state partly caught up. A read whose
  store does not answer a read it needs is `STORE_UNAVAILABLE`.
- **Readiness.** A process with no state replays a journal from entry 1 before a commit's own work, within 120
  seconds that do not count against the commit; it runs inside the commit's call, so a first record it applies is the
  commit's answer even when readiness then fails. Its other failures keep their class, and an unanswered read is
  `STORE_UNAVAILABLE` with `submitted: false`.
- **The latch** (§4.3) holds until the process restarts.

Limits of this version:

- It relies on the store: create-only writes apply at most once and only to an absent key; a conditional write is
  compared atomically with the key's token, and a read gives the bytes and the token of one version and every write
  applied before it; the root changes only by the catalog's writes, and is never rolled back, replaced or deleted
  by anything else; a write applied stays applied; and two different roots have different tokens (the filesystem
  store makes a random token per write; on S3 and R2 the ETag of a single-part write changes with its bytes).
- Under any other fault it refuses on the evidence it reads, and promises no detection: damage that no read touches
  stays unseen until a cold replay reads it; a cold process cannot tell a root that was rolled back, replaced or lost;
  a bootstrap after such a loss can found a journal again; and a candidate's provenance is not authenticated.
- On R2, one write per second per object means a scope commits at most about once a second.
- A process holds the whole chain and state in memory while it replays: this version serves catalogs whose journal
  fits in memory.

A snapshot contract, when it is written, must at least keep these properties:

- a reader still authenticates the chain back to entry 1 (§2.2), so a snapshot saves replay work but never the
  proof that every epoch appears once;
- a snapshot names the exact entry it was cut at, by sequence and digest, and the reader replays the entries after
  it;
- a snapshot says what its journal needs of a reader, void entries included and never forgetting a need whose
  state is gone, so that an older reader refuses it instead of reading past a change it does not know;
- a reader that doubts a snapshot in any way replays from entry 1, and a malformed snapshot is never an error of
  another kind.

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

- The place decides what it takes, and anything else is `CONTENT_ASSET_KIND` with a text that says what it takes:
  - an image (Markdown, the page field `image`, an image field of a block or component) takes an item of the kind
    `image`;
  - a Markdown link, in running text or in a text or list field of a block, takes an item of every other kind. A block has
    no field of its own for a file.
- A link in the Markdown text of a component (lesson text), or with the scheme in other letters than `asset:`, is
  `CONTENT_URL_SCHEME`.
- **Only a link that the page's HTML has is a use.** It is read from the finished HTML. A link that what it stands in
  leaves out (the text of a reference that is shown as a picture, a cell beyond the columns of its table) is
  `CONTENT_ASSET_NOT_LINKED`, one in the text of another link `CONTENT_LINK_NESTED`; the page then has no body and no
  file of it is asked for, recorded or published. A link in a block that the code cannot build is only named (§6.1), as
  a picture there is.
- `asset` cannot be the name of a reference kind of the site code (`references/asset.json` refuses the code release), nor
  of a collection.
- **The HTML of a link** is that of a link to a data file of the page
  ([content-components.md](content-components.md) §5.3): the address `/media/<sha256>.<ext>`, then `type`, `data-file`
  (the kind) and `data-file-name`. The name is `took.name` (§7.1). A link to an item of the kind `file` has
  `type="application/octet-stream"`, `data-file="file"` and also `download="<name>"`. None of this needs the site's
  `files` setting, and `files.allow` does not matter: who may put a file into the catalog is asked at its upload, and
  whether the site takes a video too.
- A linked file is no file of the page's folder: it has no companions and no narration sidecar, and `page.data` of a page
  result does not list it.
- The author's alt text wins. Where it is missing (`![](asset:…)`), the page takes the item's own, in the page's
  language, then its primary subtag, then the site's default language; `CONTENT_IMAGE_ALT_MISSING` is given only when
  the item has none either. A decorative picture (`![ ](asset:…)`, `alt: ""` in component YAML) takes nothing.

### 6.1 The source snapshot binding

A reference by path is resolved to an **id** when its source is synced, and the id is kept in the source snapshot:

- The manifest of a source snapshot (`source-snapshot/1`) gains the map `assets`: each name its pages use for an
  item (an authored reference, or a path a push of pages maps to an item) → `{"item", "ref", "origin"?}`: the id it
  resolved to, the reference as the author wrote it, and, **reserved**, where a source first showed the item.
- The map is part of the snapshot's identity. It is **absent** when a snapshot has no item reference, so the
  schema stays `source-snapshot/1` and every snapshot made before the catalog keeps its identity.
- At sync, the item must be `active` and of a kind the place takes, and a picture within the site's limit of an image.
- A path that is later given to another item does not change what a snapshot that was already selected names.
  A sync at which a reference whose text did not change would resolve to another item than in the selected snapshot
  (a path was freed and taken by another item) is refused (`CONTENT_ASSET_REBOUND`, naming both items): the author
  confirms by editing the reference.
- The map holds every reference its pages name, by the Markdown parser's reading: images, component image fields, the
  page image and links, also in a block the live code does not know, which other code may read later. Such a name keeps the
  item it was last known to mean, whatever is wrong with that item now (its kind, its size, that it is in the trash or
  gone); it may not
  come to mean another one (`CONTENT_ASSET_REBOUND`) and must be of a valid form (`CONTENT_ASSET_INVALID`). A name that
  never meant an item is left out, and a preview that reads it says so (`CONTENT_ASSET_UNKNOWN`: sync the source again).
- One check says whether an item may be used, at a sync, a preview, a publication without one, `page check` and in
  `foliwake dev`: it is not in the trash, it is of a kind the place takes, and a picture is within the site's limit of
  an image. The size of a linked file is asked where a release is made (§7.2).
- **An item in the trash** is told apart from one that does not exist: its path, its former paths and its id are
  `CONTENT_ASSET_TRASHED`, with the command that restores it, also on a page whose snapshot was selected before the
  trash. It is never among the nearest names, which are of items that the place could take.
  - A sync asks twice: when it renders its pages, and once more inside the lease of its selection, by one read of the
    catalog, for the items its pages show. One put in the trash meanwhile rejects the sync with the same problem;
    nothing is selected.
  - Refused, since they bind the current versions of the items: a preview of a page that names one, a publication
    without a preview, and a migration preview (`migration.prepare`, and so `code.deploy`), which builds every live page
    again.
  - Not refused, since they bind nothing: the publication of a reviewed preview, the commit of a migration preview,
    `code.release` and `code.rollback`, which put other code to the live content as it is, and a full rollback. So a
    rollback can bring back a page that shows an item in the trash (§7.4).
- A working folder (a source without snapshots) has no map: its names are resolved when it is read.
- A source that resolves a reference, and a preview that binds one, act for their site, which may use its own files.
  The right of who started them decides only whether the names of other items are told (§9).
- Usage is derived, never authoritative. The usage of a site release is the shared module's cache at
  `bindings/v1/assets/usage/<site release>.json`, rebuilt from the release's uses records whenever it is missing.
  The items that the selected snapshot of each source binds are recorded at `usage/v1/snapshots/<source>.json`,
  because a selection is local state that a server with an empty disk must be able to recover (**reserved**: its
  rules come with usage). Neither decides anything on its own.

### 6.2 Working folders

`foliwake dev` and `page check` resolve the references of a working folder through one resolver (`src/catalog/local/`).
They ask the site's own catalog where its storage is at hand, else the server the folder is linked to
(`.foliwake/connection.json` in the code root) with the sign-in this computer keeps for it: `media.resolve` for names
(§11), and the file by item and version (§8) for `foliwake dev` when a browser asks for a picture or a linked file. The
link and the sign-in are read again before each of these questions.

Each build of the folder asks one question: for the names of exactly its pages, as the Markdown parser reads them, in as
few requests as the length of an address allows, at most six of them on their way at once. Text in code, hidden files
and files that are no pages are not looked at. The pages are then made from the same reading of their files. What the
question brings, an answer or none, belongs to that build and to nothing else. When the link or the sign-in is another
one before every request is answered, or the question takes 30 seconds, there is no answer.

| The answer | A name | Said |
| --- | --- | --- |
| there is one | is checked as at a sync | the same errors; `CONTENT_ASSET_UNKNOWN` with up to three of the nearest names, former paths included |
| there is none: a refusal, no sign-in, no connection, a timeout, any failure of any of its requests | is a placeholder, every one of them | one warning a page that says why, `CONTENT_ASSET_UNCHECKED` |
| the folder is not linked; **no server is asked**, also not the one this computer is signed in to | is a placeholder | one warning a page: link the folder |

- A reference of no valid form is an error everywhere (`CONTENT_ASSET_INVALID`).
- **Nothing about names is kept on disk, and no earlier answer is used in the place of a missing one.** Without an answer
  the next page load asks again.
- `foliwake dev` builds the folder for every request; with `--watch` it keeps the site until a file changed. When its
  answer is 30 seconds old, or missing, and no file changed, the next page load asks again: with the same answer the
  site stays, with the time of this question; from another answer, or none, the next site is built. So it shows a changed
  item, or that access is gone, at the first page load at least 30 seconds after the last question. A page load asks at
  most once. Nobody is asked while nothing is loaded, and an open page does not reload by itself for a change of the
  catalog.
- **An answer is of one server, site and sign-in.** Before a kept site is shown, and before each picture or linked file
  of the catalog is answered, the link and the sign-in as they are now are compared with those of the answer. When they
  are others, the question is asked again first, whatever its age.
- Originals are kept in `<user cache>/originals/` once their SHA-256 was checked. That folder is shared by every
  project of the person and is **no permission**: the dev server answers exactly the pictures that the pages of the
  present site show, and `404` for any other. The next site replaces them with itself; a build that failed, or has no
  pages, shows none. A request for a picture whose answer is 30 seconds old
  renews the site first, as a page load does. Each original is fetched once, however many ask.
- A failed read of an original that is about its file alone (`MEDIA_ORIGINAL_MISSING`, `MEDIA_ORIGINAL_UNREAD`,
  `FILE_NOT_STREAMED`, `DOWNLOADS_BUSY`, or other bytes than its SHA-256) shows a placeholder. After any other failure
  no picture of the site is shown until the next page load, or until a question that ends later has an answer: the
  newest word of the server counts. Without `--watch`, another build that waited for the same original goes by its own
  answer, which ends within the 30 seconds.
- `page check` reads no original.
- **Linked files.** A link is checked as at a sync by both. `page check` gives it the HTML it will be published with, and
  so does `foliwake dev` but for the address. Without an answer it is `<a href="#">`. The nearest names are not told for
  a link. `foliwake dev` sends the files at addresses of their own, `/media/.asset/<sha256>.<ext>`: a data file of the
  content folder is at `/media/<its path>`, and no part of such a path begins with a dot, so the two never share an
  address, whatever a local file is called, and each link has the checks of its own file.
  - Only a file that a page of the present site links is sent, by the rule of the pictures above: the answer that names
    this item and version still counts, for the same server, site and sign-in. This is asked before anything is done for
    a request, also for a file that is on this computer, and again right before the first byte of the answer, since the
    fetch may have taken minutes. Any other of these addresses is `404`.
  - The file is fetched when a browser first asks for it, by item and version (§8), once however many requests wait. It
    is written to a temporary file as it comes, and gets its name in `<user cache>/files/sha256/<xx>/<sha256>`, the
    cache that `foliwake asset fetch` fills too, once its size and SHA-256 are right. The requests are answered after
    that. A browser that leaves ends no fetch that began; a server that sends nothing for 30 seconds does, and so does
    the end of `dev`. Four files are fetched at once by one `dev`, the others wait; a file that nobody waits for any
    more leaves that queue. When its turn comes, the question above is asked for the file again, so it is fetched with
    the sign-in of then. A file that a storage on this computer holds whole in memory while it sends it counts in the
    128 MiB of the downloads (§8); one over that cannot be had at the moment (`502`).
  - Every file is hashed whole through the open handle that it is sent from, a fetched one too, once for as long as it is
    the same file (device, inode, size, times of change). One that was replaced or written to is hashed again. A damaged
    one is removed and fetched again.
  - **Over 200 MB** (200,000,000 bytes) a file that is not in the cache is not fetched: `503`, with a text that names
    `foliwake asset fetch --item <name>`.
  - It is sent from the disk with `Cache-Control: no-store`, the SHA-256 as its ETag, and the type, ranges and headers of
    its kind (releases-delivery.md §8.6): `206` for a range, `304`, `416`, and a large indexed file in parts only. A file
    that is only downloaded has the policy of §8.1 with every one of these answers, and its name in the link.
  - A file that cannot be had is `502` with the reason, and the terminal says it once, until the file is sent. After a
    failure that is about the file alone the next request tries again, and so it is after a failure of a link or sign-in
    that is not the present one any more. After any other no linked file and no picture is sent until the next page
    load, as above.
  - `dev --remote` passes the files of the deployed site through ([content-components.md](content-components.md) §9).
- **Where the working files name an item.** `media.uses` (§11) cannot know pages on a computer. The engine tells the open
  CLI of them through its local runtime (`namedPictures`): each name in the pages of the site's working folders, of a
  picture or in a link, as it is written (a path, a former path or `~<id>`), with its file, its line and the ID and path
  of its page. A name in a component has the line of the component. The names are those a build reads, from the text alone: no server is asked, no
  picture is opened and nothing is written. The caller compares them with the path, the aliases and the id of an item.
  - What was not read is part of the answer, because it may name any item: a page or folder that cannot be read, front
    matter that is no valid YAML, a component that is refused, a page image that is a list, and every source whose
    pages are not files on this computer.
  - A name in another field of the front matter, or in the metadata of a section, is a plain value and no reference.
  - `--content` stands in for the sources, as in `page check`. The only site of a project is taken whatever its id is; one
    of several is chosen by the id of the site on the server.
- **Whether the working files name it rightly.** The local runtime also tells the open CLI whether each of these names
  leads to something its place can use (`assetReferences`). It builds the pages of each working folder as `page check`
  does, with the same site code and through the resolver above, so what it says of a reference is the diagnostic of
  `page check` for it, with the name it is about. It does so in a linked folder too, where `page check` checks the copy
  on the server.
  - `problems` has the diagnostics about references: the `CONTENT_ASSET_*` codes, and a missing alt text, a link in a
    link and a link without a text where the reference is one to an item. It also has the refusal of what would be a
    reference: the scheme in other letters than `asset:`, or a link or a picture in the text of a component. The page's
    own check gives each diagnostic its reference where it is made; no text is searched for names.
  - A name that only a draft (§6.3) has is a problem, as for a preview. `foliwake dev` alone shows drafts.
  - `former` has each place that uses a former name, with the present path. It works, and is no problem.
  - **A reference is checked only when its check ended**: its problem was reported, or nothing is wrong with it. A folder
    is read once, and both the names and the build come from that reading. Every name whose check did not end is in
    `unread`: nobody could be asked what it means, or it stands in a part of the page that was not built. A link is
    also looked for in the finished HTML (`CONTENT_ASSET_NOT_LINKED`), so a good link of a page with any error is there
    until the error is gone.
  - `unread` also has every other error of a page or a folder, as the build tells it: the build went no further there,
    and may have missed a name. A component fence in other letters, which is shown as code, is there too.
  - `complete` is false when `unread` has anything, or when nobody answered. Then no list of problems is a whole one.
    Sources whose pages are not on this computer are in `elsewhere`, and do not make it false.
  - `catalog` says who answered, or why nobody did. Each folder is a build with its own question.
  - **Whose files they are is looked at first**, whatever the pages name and whether or not somebody is signed in. The
    site that is asked about (`site`, and `server` when it is given) must be the one the folder is linked to; what the
    project calls it does not count. A site whose storage is at hand answers for its own ID, and for a `server` only
    when its folder is linked to that server as this site. Another one is `other-site`: its catalog is not asked. A
    folder that does not say of which site it is, is `unanswered`. In both cases `complete` is false.

### 6.3 Drafts of pictures

A picture can be looked at in `foliwake dev` before it is in the catalog. The author saves it in the drafts folder of the
project, `.foliwake/drafts` of the code root unless the project names another one:
`.foliwake/drafts/signs/left-arm.png` is a draft of `asset:signs/left-arm`. The folder is ignored by Git in a new project,
and nothing of the engine writes to it or removes from it.

- **Another folder.** `draftPicturesDir` of a site in the project configuration names it, relative to the file or
  absolute; it may be in another repository than the code. It is then the only folder. One place decides where the drafts
  are (`src/catalog/local/drafts-folder.ts`), and the engine tells it to the open CLI through its local runtime
  (`projectDrafts`), with the paths as they are from the folder a command runs in.
  - The configuration is refused when the folder, as written or behind links, holds the site code or a `local-markdown`
    source (their pictures would be drafts), is inside a folder of released site code, or is inside such a source with no
    hidden name on the way (its pictures could be content). Sources pass over hidden names, so `.foliwake/drafts` beside
    the pages is a good place. Only the folders of `local-markdown` sources are known here: in the repository of a source
    of another kind a hidden folder is the author's own care.
  - One that does not exist has no drafts. One that is a link, or no folder, is an error for every name.
  - Drafts at the usual place are then not shown and not moved. `foliwake dev` says at its start that they are there.
  - It is a setting of a computer with working files. A site in the database of a server is refused with it.

- **Who sees it.** Only `foliwake dev` over working files. A sync, a preview, a publication, `page check`, `dev --remote`
  and the capture of site code know no drafts. A draft is no item and no version: a page that shows one records no use,
  its bytes are kept nowhere but as image variants of the local cache, and never among the originals of §6.2.
- **Names.** The path below the folder without the extension is an item path (§1), taken exactly as it is written. `asset:~<id>` always means
  the catalog. The extension is one the catalog takes, in any case (`.jpeg` is `.jpg`). Hidden files and files that are
  no pictures are passed over.
- **States.** The SHA-256 and the canonical extension of the draft are compared with the versions of the item of its name,
  told by the one question of the build (§6.2), for one server and one site. Another link is another question (§6.2).

| State | When | The page shows |
| --- | --- | --- |
| new | the catalog has no such name, or none the caller may read | the draft |
| different | the item has these bytes in no version | the draft |
| matches version N | they are those of the current version, or else of an earlier one, the latest of them | the current picture of the catalog |
| not verified | there is no answer; or it matches no version told, and the server tells no versions or not all of them | the draft |
| invalid | see below | an error, `CONTENT_ASSET_DRAFT` |

- **Without an answer** (no link, no sign-in, a refusal, a timeout) a valid draft is shown all the same, and pictures of
  the catalog on the same page stay placeholders by the rules of §6.2. A draft never extends an answer to anything else.
- **Invalid.** What claims a name and cannot be its draft is an error of every page that uses the name; the picture of
  the catalog is never shown in its place. It is checked as an original is: one still picture, whole, of the type of
  its extension, within the pixel budget and the size of an original; and within the image limit of the site, when an
  answer told it. Also invalid: the name of an item in the trash or of an item that is no picture, which only an answer
  can tell; two files of one name;
  a picture format no page shows (`.svgz`, `.heic`); an SVG that §8.3 refuses; anything but a regular file; and a former
  path of an item, which only an answer can tell. A file whose own name is no item path (`Left arm.png`) is an error for
  the name `asset push` would fold it to, but only when no file has that name exactly.
- **No links.** No step from the code root down to a file may be a link; the code root itself may be behind one. A folder
  that the project names may be behind one too, but it is none itself, and no step from it down is. A linked
  folder is an error for every name below it, a linked drafts folder for every name, a linked state folder when a drafts
  folder is behind it. The listing, every reading and the watching of the folder go by this one rule, and never read more
  of a file than its size allowed when it was opened.
- **Alt text.** The author's wins, then that of the item with the name. Without an answer a missing one is not warned of.
- **Addresses** hold the name and the SHA-256 of the draft, with the usual widths; an SVG has its own width only. They
  answer while the present site shows the draft and its file has these bytes.
- **Reading.** Every build lists the names in the folder. It reads and decodes only drafts that pages name, and one that did
  not change since an earlier build is not read again. A request for a variant reads the whole draft and compares its
  SHA-256, also when the variant is in the cache.
- **`--watch`.** The files of the folder are inputs of the kept site and are polled for the reload of open pages, each
  second also where the rescan interval of the content is 0.
- **The list.** The HTML pages of `foliwake dev` name the drafts in use in a corner, with state, file and pages, and the
  terminal does when they change. A draft with the bytes of the current version is not listed. The plain body of a page
  has no list.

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
- A version of the kind `file` has also `original` (§4.1), in `versions` as in the journal; no other has it.
- `occ` is the occurrence, in the grammar shared by every binding domain (2 to 4 segments of `a-z 0-9 _ -`, at most
  128 characters): `body:image:<n>` and `body:file:<n>` for references in running text (the Markdown of a block
  included), `n` counted from 1 in source order among the references of that use; `front:image` for the page field
  `image`; `block:<ordinal of the block>:<field>` for a block field. It is the key by which a later build finds
  the values of an earlier one.
- A link is `body:file:<n>` wherever it stands, and links and pictures are counted apart, so a link changes no id of a
  picture. A link in a block that the code cannot build is counted, and has no row.
- A picture written in Markdown is `body:image:<n>` wherever it stands, in the running text or in a block of any kind,
  so the ids do not depend on which blocks the code declares. An image field of a component fence is
  `block:<n>:<field>`: `n` counts the fences of the page from 1, and each run of other characters in the field becomes
  one `-` (`steps[0].image.src` → `steps-0-image-src`).
- `as` is the reference as the author wrote it. `use` is `image` or `file`. `to` is the key of the bound version.
- `took` holds every value the page's HTML took from the item for this occurrence, as it was written into the HTML:
  `alt`, the item's text in the page's language, when the author wrote none; and for a link to a file `name`, the
  file name shown: the last segment of the authored reference (of `~<id>` the id without `~`) and the version's
  extension, or `original` for the kind `file`, so a move that leaves the authored text in place (it resolves through
  the alias) leaves the name as it was. A value the page did not
  take is absent. Two uses of one version may differ.
- **Open:** `focus`. A focus point taken from the item belongs in `took`, but canonical JSON takes safe integers
  only, so its encoding (for example two integers per mille of width and height) is not fixed yet. No record holds
  `focus` until it is.

### 7.2 What an entry lists

- A version of class `media` is delivered: its key `media/<sha256>.<ext>` is in the entry's `media`. A data file
  that came from an item is also in `metadata.files`, under the name `asset:~<id>@<n>`, with the record of
  [releases-delivery.md](releases-delivery.md) §3.1 (`{sha256, ext, kind, type, bytes}`), so release views list it as
  they list any data file. Nothing is uploaded or copied: the object is there since its upload into the catalog.
- **Apart from the limits of data files.** Such a row is told by the bound version it matches: its name is that of a
  version in `metadata.assets`, with the same hash and format. It counts neither against `files.maxReleaseBytes` nor
  against the site's limit of its kind. A data file of the page's own folder with the same bytes is a row of its own and
  counts as ever.
- **The largest file that can be delivered.** The catalog takes files of up to 5,000,000,000 bytes; a Worker sends files
  of up to its `MAX_ASSET_BYTES` (releases-delivery.md §8.6.6). A site whose cache is `cloudflare` is delivered by a
  Worker, and states its number as `maxAssetBytes` beside `provider` in its `cache` setting; without one the Worker's
  default counts (100 MiB). Any other site has no such limit. A release that lists a larger file of the catalog, or a
  larger video of a page's own folder, also one behind a pointer, is refused
  (`PUBLISH_DATA_LIMIT`, with the file, its size and the limit). Asked of the whole composed release with the limits of
  data files, before anything is uploaded: at a preview, a publication with or without one, each rebase, a migration
  preview and its commit. An operation that recovery sends again, or that only gets a new parent, is asked again, by the
  settings of the process that sends it; about files of the catalog, which it keeps with the operation. A video of a
  page's own folder is not asked again then: it was when the release was composed. A full rollback, an unpublish and a code release compose no pages: they are asked
  neither this nor whether the files of the release are stored (§7.4), so that a page can always be taken back.
- A version of class `private` is never in `media` and never in `metadata.files`. For an image the entry lists the
  variants made from it, or the one public copy of an SVG (§8.3); the original is named only in `metadata.assets`.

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

- **The catalog of an operation.** A preparation reads the catalog once, at its first reference; a site whose pages name
  no item reads nothing more. An original comes from the site's store by the bound version, its SHA-256 checked. A copy
  kept in the site's state folder saves the transfer, not the question: that the store still has the object, at its
  size, is asked every time. A catalog or an original that cannot be read refuses the operation
  (`PUBLISH_BINDING_UNAVAILABLE`). No answer holds a private key or what a store said.
- **A linked file is never read.** A preparation asks the store whether it has the object of each linked version at its
  size, once for each file, and refuses the operation when not (`PUBLISH_BINDING_UNAVAILABLE`, with the reference as
  written). A store that cannot tell is a refusal too, never a reason to read the file whole. Its bytes were checked by
  their SHA-256 at the upload.
- **Every linked file of the release, not only of the pages it prepares.** The same question is asked for the pages a
  preview keeps from an earlier one or copies from live, and for the live pages beside those of a publication, on each
  rebase and before recovery sends an operation again: once for each key in an operation. A file that is gone or has
  another size refuses it (`PUBLISH_BINDING_UNAVAILABLE`, with the pages that link it).
  The operation keeps the list of these files, so recovery checks them without reading the release again.
- Where an operation compares stored bytes for another reason (a migration commit, a preview kept from another server's,
  `FOLIWAKE_VERIFY_EXISTING=1`), a linked file is hashed as it streams, and never proved by an ETag, whose other answer
  is the whole object. A store that cannot stream is refused (`PUBLISH_BINDING_UNAVAILABLE`).
- **How availability is asked.** Before a live write, each page's uses record is read, and the store is asked whether it
  has the original of each bound version at its size; the bytes themselves are checked by their SHA-256 when a build
  reads them from the store. A storage that does not answer this question is a failure of the store, not a refusal:
  a first attempt fails (`PUBLISH_STORE_FAILED`), and an unknown commit stays unknown until recovery gets an answer. A
  full rollback asks only for the uses records of the pages it changes, before its commit and in its recovery; one that
  is gone refuses it (`PUBLISH_BINDING_UNAVAILABLE`). A conditional write that the store adapter sends again within the
  deadline of that one write is the same write, so the question is not asked again; it and the write are never atomic.
- **A migration shows what is current.** Its preview binds the current versions, so a live page may show other pictures
  after it than before. The result of the preview names those pages, and an automatic release (`code deploy` with
  `codeRelease: auto`) holds when there is one (gate `data`, as for collections): the preview stays, for a person to
  review and release by hand. A page whose binding live changed since the preview refuses the commit
  (`PUBLISH_SUPERSEDED`).

### 7.5 "Data updated"

A page of the preview is marked as data updated ([pages-api.md](pages-api.md)) when one of its bound versions is not
the current one of its item, when an alt text it took reads differently now, or when its uses record is gone. Told
from the bindings and the state of the catalog alone, with no sync and nothing rendered. The answer is kept for that
preview, that state of the catalog and the records that are gone, as they were seen together: each request reads the
catalog's root and asks for each such page whether its record is there, and an answer during which one of them changed
is not kept. A preview without items costs neither. When a part cannot be told, no page is marked and `dataKnown` is
false. Not told: an alt text an item was given after a page was built without one, since a binding records what a page
took.

## 8. Key classes

- **`media`**, at `media/<sha256>.<ext>`, is delivered as today, on each path by its own rule:
  - public HTTP, once a committed live release of the site lists the key
    ([releases-delivery.md](releases-delivery.md) §2.1);
  - preview and branch hosts, by the rules of that document (§3.4.1);
  - the read broker of a store of one site, by the key's shape; on a store an organisation shares, only a key the
    site's committed chain lists;
  - a file that is only downloaded (`fwdl`) by the narrower rules of §8.1.
- **`private`**, at `private/<sha256>.<ext>`, is sent by the engine's authenticated API only, to a caller with
  `media.read` on the scope, after the check of §9.

- The class of a version follows its kind (§4.1): an `image` original is `private`; `audio`, `video`, `indexed`,
  `geojson`, `text` and `file` are `media`. Build inputs and other bytes that must never be public are `private`.
- The API reads the file of a version, of any kind, by its item and version, never by its hash:
  `GET /api/sites/<site>/media/items/<item id>/versions/<n>`, with a sign-in key (not that of an author extension);
  `404 MEDIA_ITEM_UNKNOWN`, `MEDIA_VERSION_UNKNOWN` or `MEDIA_ORIGINAL_MISSING` (gone, or other bytes in its place),
  `503 MEDIA_ORIGINAL_UNREAD` (the storage did not answer) or `FILE_NOT_STREAMED` (it cannot send a file in pieces),
  `429 RATE_LIMITED` over 1,200 requests a minute of one key (not of its account), `503 DOWNLOADS_BUSY` as below.
  - It is sent with the headers of §8.1 for every kind, `Cache-Control: no-store`, `Accept-Ranges: bytes`, its SHA-256
    as a strong `ETag`, and a file name: the last segment of the item's path as it is now, the version, and the
    extension of its format, or `original` for a file that is only downloaded (`left-arm-v2.png`, `engine-v1.pdf`).
    Only a player of the dashboard gets another `Content-Type` (§12).
  - `GET` only. One range (`bytes=a-b`, `a-`, `-n`) is `206` with `Content-Range`; one beyond the end is `416` with
    `Content-Range: bytes */<size>`, before the storage is asked. Several ranges, and a value that is no range, get the
    whole file (`200`), and so does an `If-Range` with anything but the ETag. `If-None-Match` is not looked at. This
    holds for every kind and size: an indexed file is not held to parts here (releases-delivery.md §8.6.8).
  - Of a range only that range is asked of the storage. It has to be of an object of the version's size, at the place
    and of the length asked for, but it cannot be held to the SHA-256 of the file; a range that is the whole file is
    read and checked as one. Its last piece is sent only once the storage has ended the range at exactly that length,
    so a range with bytes missing or too many is refused before the first byte or ends incomplete. A storage that sends
    the whole object instead of a range is refused (`503 FILE_NOT_STREAMED`). The access check, the limits and the
    bounds below are the same for a range and for the whole file.
  - The whole file is sent as it comes from the storage. The size is compared before the answer begins; the last piece
    that holds a byte is sent only once the count of all bytes and their SHA-256 are right. So other bytes of the same
    size are a `404` when the storage gives the file in one piece; else the connection ends before the answer is
    complete. The caller checks the SHA-256 all the same.
  - A storage that fails, or gives nothing for 30 seconds, is `503 MEDIA_ORIGINAL_UNREAD` before the first byte. After
    it the connection ends, and the server's log says why. The time begins again with each answer and each read that
    brought something. A client that takes less than 64 KiB in 30 seconds is cut off too.
  - Four pictures are on their way at once in a server process, the others wait. Other files have a bound of their own,
    shared with the downloads by hash ([files-api.md](files-api.md) "Download"): 16 at once, and 128 MiB of files that
    the storage holds whole in memory while it sends them. Over it the answer is `503 DOWNLOADS_BUSY` at once, with
    `Retry-After`. A local folder holds a file whole that it stored in one row (every file up to 4 MiB, and one that
    was written in one request); such a file over 128 MiB is sent alone. This is the one exception from reading only
    the range asked for: of a file in one row it reads all of it for any range, and the range counts with the bytes of
    the whole file. A file stored in chunks is read by those chunks alone that the range touches.
  - Of the 16 places, players of the dashboard (§12) have at most 8 at once; one more is `503 PLAYERS_BUSY`, with
    `Retry-After`. When all 16 are taken, by whomever, that comes first: a player gets `503 DOWNLOADS_BUSY` as any other
    request does. A browser decides itself how long it keeps the answer of a player open, and this leaves places to
    downloads. The 128 MiB are shared by both.
  - Whether the file has a validation receipt is not asked: a version names a file only once it has one (§11).
- No origin, no read broker, no preview or branch host and no public address reads a `private/` key, in any way of
  reading: whole, by range, for its headers or as a stream. This holds whatever the read mode of the site.
- The storage graph (`sites.storageGraph`) names the keys of the originals its pages are bound to, and asks the store
  whether each is there and for its size, never for its bytes. It needs `storage.inspect`, as for the other private keys
  it names. What the catalog says of an item now, its title, path and current version, it adds only after the check of
  §9, apart from what the release bound (`item.now`), and reads it within its own time through a handle that only reads.
- A release never lists a `private/` key in `media`, and nothing that names bytes by hash alone can read one. The batch
  check for the catalog tells who may change the catalog whether the store has a picture, and none of its bytes
  ([files-api.md](files-api.md), "Files of the media catalog").
- The same bytes may exist in both classes. They are then two objects, on purpose.
- Derived private files have keys below `private/derived/` (**reserved**).

### 8.1 Files that are only downloaded (`fwdl`)

The policy for versions of the kind `file` (§4.1). Every responder below follows it. The uploads for the catalog store
such files ([files-api.md](files-api.md), "Files of the media catalog"), the procedures of §11 name them, and pages link
them (§6).

- **Key.** `media/<sha256>.fwdl`, written once, at the upload. There is no private copy and no second one for
  publication. `original` is no part of the key: two items may share the bytes under two names.
- **Who is sent it.**
  - Public HTTP: only once a committed release of the site's live history lists the key, as for every key of `media/`.
  - Protected preview and branch hosts: once a committed release of the preview's history lists it, not the current one
    alone.
  - The read broker: only by the committed **live** history, in each operation that streams the file or tells its
    facts, also on a store of one site, where other keys of `media/` are answered by their shape. A preview never goes
    through it. Its read of a whole object (`read()`) refuses every such file, listed or not, before it reads anything.
    It proves this itself, as an origin does (releases-delivery.md §2.1): the release live now first, then its
    history. A file that history does not list is refused; a history longer than one read may walk is `503` until the
    reads after it have walked the rest (releases-delivery.md §8.6.6). The origin and the broker of a Worker each walk
    for themselves: the broker begins once the origin has its proof, so such a file takes about twice as many requests
    as an image that the same release lists.
  - The engine's API: to a member who may read the files of the site (`files.read`), by hash
    ([files-api.md](files-api.md) "Download"). An upload that was never published is guarded as a recording behind a
    pointer is, not as an original of an image.
- A file that was published is public under its address from then on, also when the page that links it is restricted. This
  holds for a linked file of every kind. The result of a preview names the pages it built that link such a file and are
  closed: the first twenty, and how many more. The `access.yaml` of the code that the preview names decides. Without that
  file every page is closed on a delivery Worker, which the engine knows by the `cache` setting of the site
  (`cloudflare`); of a site without that setting it does not know, and says nothing.
- **Headers.** One policy for every responder and every answer about the file, whatever `original` says: `GET`, `HEAD`,
  `206`, `304`, the `416` of a range beyond its end, and an answer from a cache:

  ```http
  Content-Type: application/octet-stream
  Content-Disposition: attachment
  X-Content-Type-Options: nosniff
  Content-Security-Policy: sandbox; default-src 'none'
  Cross-Origin-Resource-Policy: same-origin
  ```

  Ranges are allowed. `attachment` has no file name at the address by hash, since one address may have several names:
  the name stands in the `download` of the link. A download by item and version (§8) names its file, made by the engine
  from the path of the item and `original`, both of a restricted alphabet.
- The policy is one function of the shared formats (`downloadOnlyHeaders`, `@foliwake/release-formats/download-only`).
  A responder gives it the headers of its own (caching, length, ranges), and none of them can replace one of these. A
  download by item and version gives it the file name too; any other name than the engine makes is refused.
- A refusal is no answer about the file: `403`, `404`, `422` and `503` say the same for a file that is not there. They
  are the responder's ordinary refusal pages, with its own headers, and hold no byte of the file.
- A responder that cannot stream refuses such a file before it reads it.
- An address under an asset prefix (`/news/_fw/media/<sha256>.fwdl`) is the same address everywhere: every responder
  that takes prefixes decides by its default form. `foliwake dev --remote` takes for such a file exactly the addresses
  an origin does. `foliwake dev` sends a linked one at its own address (§6.2) and answers `404` at each of these; a
  local file whose folders only look like one (`scripts/demo.fwdl/app.js`) is served as any other.

| Responder | Answer |
| --- | --- |
| Live, preview and branch listeners, also behind the one-port server's sign-in; the delivery Worker | sends it: `GET`, `HEAD`, one range, `304`; `416` for a range beyond the end |
| The Worker's edge cache | the same headers for a hit; ranges go to the store. The files have cache keys of their own (`download-v1`), so images and data files keep theirs |
| An origin over a store that cannot stream | `503` |
| Website history, the review route of an integration | `403`; the availability check of a version hashes it as it streams |
| The files API, with a sign-in key | sends it whole, `GET` only; `Range` is ignored. A dashboard session gets `404` |
| A version of an item (`GET …/media/items/<item id>/versions/<n>`), with a sign-in key or a dashboard session | sends it, with a file name (§8): `GET` only, one range, `416` for a range beyond the end. A player gets `422 MEDIA_KIND_UNSUPPORTED` (§12) |
| The thumbnail of a version | `422 MEDIA_KIND_UNSUPPORTED`, as for any item that is no picture, also with an `If-None-Match` |
| `foliwake dev` | sends one that a page of the working folder links as an item (§6.2): `GET`, `HEAD`, one range, `304`, `416`; any other is `404`, before a file is read |
| `foliwake dev --remote` | passes on what the deployed site answers, with these headers of its own making |
| The media proxy of an application (`@foliwake/server`) | `404`, without asking the site: it takes images only |
| Varnish, both templates | passes every such address, keeps no copy |

- An address with another spelling of the extension (`.FWDL`) or with the author's own (`.html`) names no such file.
- `fwdl` is no kind of data file: the engine's kinds registry refuses to start with it, `files.allow` cannot name it,
  and a relative link of a page, a pointer, a push or an upload for a source that names one gets what any unknown
  extension gets. Only the uploads for the catalog take it, and a page names it as an item.
- **Receipt.** An upload writes one for the format `fwdl`, which says that the bytes have the SHA-256 of the key;
  nothing else is known of them. A version needs it (§11): it is what says that the whole file arrived. A download asks
  for none, by hash or by version: the key is written only after the comparison, a version only with the receipt, and
  the bytes are compared again on their way.
- The promise is that opening the address never shows or runs the file. It is not that scripts of the site cannot fetch
  its bytes: they are the site's own code.

### 8.2 Videos

A video is an MP4 file (`mp4`, `video/mp4`) of the kind `video`. It is a data file as a recording is, delivered inline
and by ranges ([releases-delivery.md](releases-delivery.md) §2.1), with these rules of its own:

- **Only where the site says so.** Of the kinds of data files this one alone is asked of the catalog too: an upload for
  the catalog, `media.create`, `media.addVersion` and `media.createPlan` refuse one with `FILE_KIND_NOT_ALLOWED` while
  the site's `files.allow` does not name `video`. Its first entry shuts out every engine that knows no `/3` (§3), so
  the setting is turned on after all of them are updated. A request that the journal has already is answered whatever
  the setting became. Turning it off again takes nothing away: what is there is listed, played, linked and published.
- **Not held whole.** A video of any size is read, checked and sent in pieces. An origin over a store
  that cannot stream answers `503`, the files API and the uploads `503 FILE_NOT_STREAMED`, website history and the
  review route of an integration `403`, each before a byte of it is read. What may hold one is bounded: the Worker holds
  a complete video of at most 16 MiB while it makes the copy for its edge cache; an upload in one request has at most
  16 MiB, and a local folder storage reads such a file from its one row; a write that finds its key taken compares what
  is there, which has the size of what is written, since the key is the hash of the bytes: at most those 16 MiB, or
  100 MiB in a storage without streamed writes, which takes no larger file; a publication that finds the file stored
  already may compare one of at most 8 MiB by its ETag, whose answer can be the file; and a storage move, which a site
  with a catalog cannot make, copies each file whole within its byte budget.
- **Its check** (§11, content-components.md §5.3) says that the boxes of the file fill it to its last byte, that it has
  one index and that a track of it holds pictures. It says nothing of the codec, nor that a browser can play it.
- **An MP4 file of the kind `file` stays one**: `application/octet-stream`, an attachment, the address `.fwdl`. There is
  no conversion. To play it, it is added again as a video under another name, since its own stays taken, in the trash
  too (§4.1), and the pages that link it get the new name and are published.
- The same bytes may be stored as both kinds. They are then two objects.

### 8.3 SVG pictures

An SVG (`svg`, `image/svg+xml`) is a picture as any other: of the kind `image` and the class `private`, named by
`asset:` wherever a picture stands, a draft (§6.3), and a version of an item that has other formats too. It is also a
document, which could hold scripts and addresses. So two things hold, and neither stands in for the other: a file that
could run or fetch something is **refused**, and every responder sends an SVG **under a policy** with which a browser
runs and loads nothing of it. The file is never changed, and the server never draws one.

- **Its check** (`src/files/svg/`) reads the whole text with a strict XML parser (`saxes`), which expands no entity but
  the five of XML and fetches nothing. Its time grows with the length of the file alone. A refusal is
  `422 CONTENT_DATA_INVALID`, or `CONTENT_DATA_TOO_LARGE` for the last point. Where one place is in the way it names the
  line: of the element, of the beginning of the attribute, or of the rule in a style sheet. Refused is a file that
  - is not UTF-8 text: compressed (`svgz`), UTF-16 or UTF-32, or one whose XML declaration names another encoding. A
    file of ASCII characters alone may name ISO-8859-1, Windows-1252 or ASCII;
  - is not one well-formed XML 1.0 document whose outer element is `svg` of the namespace
    `http://www.w3.org/2000/svg`, with every prefix declared and no two attributes of an element with one expanded name.
    The name of a namespace has at most 256 characters, and no space around it;
  - has a document type with definitions of its own, or an entity other than the five of XML. A document type without
    definitions is taken;
  - has a processing instruction whose name begins with `xml`, in any letters (`xml-stylesheet`), a declaration of the
    XHTML namespace, or `xml:base`. Instructions of programs (`<?xpacket …?>`) are taken: no browser acts on them;
  - has an element `script`, `handler`, `listener` or `foreignObject`, one that animates (`animate`, `animateColor`,
    `animateMotion`, `animateTransform`, `set`, `discard`), or an attribute whose name begins with `on`. Names are
    compared without prefix and in any letters;
  - names anything outside itself: an `href` or `src` that is no `#part` and no embedded `data:` picture (PNG, JPEG,
    GIF, WebP, AVIF); in a style sheet or an attribute that may style a `url()` that is none of these and no embedded
    font, `@import`, `image-set()`, `image()` or `src()`; `@keyframes` is refused as an animation. CSS escapes are
    resolved first, and comments count as text. An attribute may style unless it has a prefix or only describes: `id`,
    `class`, `role`, `lang`, `title`, `aria-…` and `data-…` may have any text;
  - says no size (below);
  - has more than 5 MB (5,242,880 bytes) on any site, nests more than 256 elements in each other, or has more than
    100,000 parts to draw, its outer element included. What an element names by `href` or `url()` counts as a part of
    it, each time it is named; `xlink:href` counts only without an `href`, as browsers have it. What a style sheet names
    for a class is not counted.
- **Its size** is that of the `svg` element in CSS pixels, each side rounded and at least 1: `width` and `height` in
  `px`, `pt`, `pc`, `in`, `cm`, `mm`, `q` or without a unit. One of them with a `viewBox`, which is four finite numbers:
  the other follows from its shape. Neither, or only ones that depend on the place (`%`, `em`): the `viewBox`, times 10
  until its shorter side has 16 pixels. A side over 100,000 pixels is no size. The size is a fact in the receipt, as for
  every picture.
- **On a page** it is `<img src width height alt>`, without `srcset` and `sizes`, never markup of the page. The public
  file is `media/<sha256>.svg`: the bytes of the original, whose hash it has. It is the only key the entry lists for it,
  also where a CDN resizes pictures. Each build that shows the picture makes the check again; a version that fails it is
  the error `CONTENT_IMAGE_DECODE` or `CONTENT_IMAGE_TOO_LARGE` of the page, and nothing of it becomes public.
- **Headers.** `Content-Type: image/svg+xml`, `X-Content-Type-Options: nosniff` and
  `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox`, from live, preview
  and branch hosts, the delivery Worker, the website history, the review of an integration, the thumbnails of the
  dashboard (§12), `foliwake dev` and `dev --remote`. Caches keep the headers of the origin. The original is read as
  every original is, as a download (§8).
- **The page image** may be an SVG: `metadata.image` is its address, and `metadata.image_srcset` is empty. No `og:image`
  names one, since social networks show none: the page then has the picture of the site, or none. `pageImage: first`
  passes over it.
- An SVG beside a page in the content folder stays `CONTENT_IMAGE_TYPE` ([content-components.md](content-components.md)
  §5.2).

## 9. The access check

Every read or use of an item, by whatever way it is reached, passes one check:

`mayUse(grant, item, action)`, with `action` one of `read`, `write`.

- `item` is the item itself. A request that came by an alias, an old path or an id is resolved first; the name
  that was asked is never what is checked.
- `read` needs the permission `media.read`, `write` needs `media.write`, on a membership that covers the item's
  scope: the site of the request, in the organisation of that site. Both are given to people's roles only, like
  `files.read`; a CI key has neither, and generic `read` access does not give them.
- A change that touches two places (a move) is checked for both. A path an item is to be at (of a create, the `to` of a
  move) is checked for `read` and `write` before anything there is looked at.
- What is in the way decides, also when the caller may not read it, but it is not named: a taken path is
  `CATALOG_NAME_TAKEN`, and a duplicate (§11) is refused without its path.
- The item an answer shows is checked for `read` itself, where the answer is made, wherever it came from: the state, the
  entry a commit just applied, or the journal's history. So the first answer of a repeated request passes the check for
  the item as it was then as well as for the item as it is now. What the journal commits does not depend on it: when the
  change is saved and its item may not be shown, the refusal (`ROLE_FORBIDS`) says that the change is saved.
- It is called on every way to an item: the catalog's procedures, reads of bytes, lists and counts, a source that
  resolves a reference, and work that runs later on someone's behalf, which is checked again when it runs.

| Action | Needs |
| --- | --- |
| Get or list items, their usage, the tree, search, thumbnails | `read` |
| Read an original or a stored data file, by item and version | `read` |
| Create an item, add a version, move, edit | `write` |
| Trash, restore | `write`; a trash also the right to read the site's pages (`read`), which its refusal names |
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
- `mixed.json`: entries of the first two schemas after entry 9 (`entries`, each with its result): an item goes to the
  trash, is refused what an item there does not take, and comes back; a file of any format; versions of the wrong kind.
  The state after them; an entry of `/1` that a writer left after the last of them (`pending`), with the state once it
  is adopted; and entries that stop a reader after entry 9 (`stops`), those of `/1` with what only `/2` has among them.
- `video.json`: entries of the first three schemas after those of `mixed.json` (`entries`, each with its result): a
  video is created, described, moved, replaced, put in the trash and restored; a video and a file that was an MP4 refuse
  versions of each other; one entry with a change of each schema. The state after them, and entries that stop a reader
  there (`stops`).
- `svg.json`: entries after those of `video.json`, in the same form: a picture that is an SVG is created, described,
  replaced by a picture of pixels, put in the trash and restored; a picture of pixels becomes an SVG; it takes no
  download, and a video takes no SVG. The state after them, and entries that stop a reader there (`stops`).
- `epochs.json`: a store after a reopen in place. The root (`catalog-epoch/2`, its generation counted from the list
  of root writes in the vector), genesis naming entry 1, the opening of a second epoch at entry 10 and entry 11 under
  it, a candidate at entry 12 that no root names yet, and a late entry 10 under the closed epoch; the chain a reader
  finds from the tip, the keys off it, the digest of the state after it, and two roots at the last sequences (one
  successor key left, then none).
- `binding.json`: two pages. A picture shown twice (private: not in `media`) and a linked recording
  (deliverable: in `media` and `metadata.files`). For each, its `metadata`, the vector of its uses record at its
  key, and its bindings digest.

`test/catalog/vectors.test.js` checks the vectors, and `engine-vectors.test.js` holds the engine's journal to them.
`replay-rules.test.js` and `store-rules.test.js` check the rules around them, against the reference readers and the
engine's alike: what stops a replay, each void reason, request times and the 24-hour boundary, key classes of versions,
values that are not of their JSON type, tags with duplicates, the root's classification and consistency rules,
genesis, a store without a root, and keys off the chain. The journal's conformance suite (`journal-conformance.js`)
runs the commit protocol of §3 on the memory store, the filesystem store, S3 and R2; the history oracle and the
deterministic schedules (`journal-oracle.test.js`, `journal-schedules.test.js`) hold its answers to §3.4.

An implementation is held to these files: it serializes each record to the listed size and digest, finds the listed
chain in the store of `epochs.json` from its root, replays the journal to the listed state, and gives each page binding
its uses record key and its bindings digest.

## 11. Core procedures

`media.*` of core, over `/api/rpc` for a client with a sign-in key. They serve the files of one site; its scope is
`{org, site}` of that site. They take files of every kind (§4.1).

| Procedure | Needs | Does |
| --- | --- | --- |
| `media.list` | `media.read` | a page of items by path or the newest first, narrowed by folder, kind, tags, a text and a missing alt text; `total` and a cursor |
| `media.get` | `media.read` | one item with its aliases and versions, and the width and height of each version |
| `media.resolve` | `media.read` | what up to 200 names in references mean: each item with its current version and size, or up to three of the nearest names; and the site's limit of an image. With `versions: true` each item also has `versions` and `versionsComplete`. A query is sent in the address: a client splits long lists |
| `media.uses` | `media.read` and `read` | the pages of the live site and of the preview that show an item, and which versions |
| `media.unused` | `media.read` and `read` | the items that no page of the live site or the preview shows, narrowed by folder, kind and tags |
| `media.tree` | `media.read` | the immediate subfolders of a folder, with the number of items below each |
| `media.tags` | `media.read` | the tags in use with the number of items, the most used first, at most 200 |
| `media.createPlan` | `media.write` | what `media.create` would meet for each of 1 to 20 files; writes nothing |
| `media.request` | `media.read` | what became of a request id: `applied`, `void`, `pending` or `unknown` |
| `media.create` | `media.write` | a new item over a stored file, with its title, alt text and tags in the same entry |
| `media.addVersion` | `media.write` | another stored file as the current version |
| `media.edit` | `media.write` | title, alt text, tags (the whole new list) |
| `media.move` | `media.write` | another path; the old one becomes an alias |
| `media.trash` | `media.write` and `read` | puts an item that no page of the live site or the preview shows in the trash |
| `media.restore` | `media.write` | takes an item out of the trash, as it was |

- **Kinds.** Each item says its `kind`, and each version `ext` and `original`: the extension the author's file had for
  one of the kind `file`, else `null`. Width and height are those of pictures, `null` for any other file. `media.list`
  with `kind` has the items of one kind. The nearest names that `media.resolve` tells for an unknown one are names of
  pictures, since a page can show nothing else.
- **Names.** An item is named by its path, by an alias, or by `~<id>`. The name is resolved first and the item itself is
  authorized (§9).
- **Versions of a resolved item.** `versions` lists number, SHA-256 and extension of its newest 50 versions, the oldest of
  them first; `versionsComplete` is `false` when it has earlier ones, which are not told. With at most 200 names, each
  answered once however often it was asked, one answer has at most 10,000 rows of history. A file that matches none of an
  incomplete list may still be an earlier version.
- **An older server** does not know `versions` and refuses the whole question: `INVALID_INPUT` with a field of the path ""
  that "holds an unknown key". A client then asks the same without it, after another look at its link. An answer without
  `versions` means that the history is not known, never that there is none.
- **Where an item stands.** `media.uses` tells it from the two content releases that live and the preview name: an entry
  shows the item when its `metadata.assets.versions` (§7.1) has a key of it. No page body, no uses record and no list of
  the storage is read.
  - `live` and `preview` count the pages that show the item and tell the versions they show (a page that shows two counts
    at both); `null` means that there is no such release. `pages` has at most 200 of them in path order, each with its
    title, its path, the address to look at it and the versions it shows in each channel; `null` for a channel means that
    the page is not there or does not show the item there. `total` counts all.
  - **One moment.** The two refs are read before the releases and again at the end. When one of them moved, everything is
    read once more; when it moved again, the answer is `MEDIA_SITE_CHANGING` (busy, retryable). The catalog is read
    between the two, after the releases, so `current` and `rev`, the revision of the item, are never older than what a
    page shows. A client that has an earlier revision of the item reads the item again.
  - **A header or footer** is told of each channel (`shared`): a page may be one in the preview and a page of its own on
    the live site. It has no address of its own. The address told is a page of the same channel that shows it, by
    the code of that channel; without such a page it is `null`.
  - **Sources.** A new preview builds a page again only while its source still has it. `source` says so of each page, and
    `sources` counts it for the pages of the preview that show the item: `has` and `gone` from what each source brought
    last, `unknown` when the page may be in a working folder or a source cannot be read. A page that has its source may
    still have dropped the picture since: no answer says that a page will show a version.
  - A release record, once read, is kept with those of the Pages answers for some time (the last few values of a site);
    one that could not be read is not. Each request reads the refs and the catalog.
  - It names pages that are not live, so it needs the right to read the site's pages (`read`, as `pages.list`) as well.
  - It cannot tell a page that was never previewed, a draft on a computer, a branch preview, or a release that is neither
    live nor the preview; nor at which places of a page the item stands. That a uses record is missing is not told here:
    the versions a page shows are known from its entry.
- **Items that no page shows.** `media.unused` tells the active items whose id is in no key of
  `metadata.assets.versions` (§7.1) of any entry of the live release and of the preview, in any version: a page that
  still shows an earlier version shows the item, and headers, footers and other shared parts are entries like any page.
  Nothing else is read, so a missing uses record hides nothing, and nothing is written, no cache either.
  - `live` and `preview` say of each release whether it was read (`state`: `read`, with its id and its number of pages),
    does not exist (`none`), or cannot be read (`unread`, with its id). `catalog.revision` is the number of the last
    entry of the catalog that was read. All of it is of one moment, by the rule of `media.uses`.
  - **Unknown is not unused.** A release that cannot be read may show any item. Then `complete` is false, `total` and
    `bytes` are `null` and `items` is empty.
  - **A damaged record is not an empty one.** A release cannot be read when it has no list of pages, or when any entry
    has no page ID, the ID of another entry, no metadata, or an `assets` without readable versions. A ref that is there
    and names no release is an error. The answers made from the same reading are as strict: `media.uses`, a trash,
    `pages.list` and the selection in `channels.changes`. `channels.changes` reads the refs as strictly in all its
    answers, but its comparison without a selection passes over damaged entries. The dashboard's own view of releases,
    delivery and recovery have readers of their own. This reading does not compare a content release with the digest
    in its name; a publication does.
  - `items` has at most 5,000 of them, that with the oldest current version first, then by path. `total` counts all, and
    `bytes` adds up their current versions. With more than 5,000 `complete` is false: narrow the question. There is no
    cursor, since two answers would be of two moments.
  - A row has the id, path, kind and title (`null` when it is longer than 200 characters), `original`, and the number,
    size and time of the current version.
  - Items in the trash, and those the caller may not read, are neither told nor counted.
  - It does not know what `media.uses` does not know, nor an item that is named anywhere but on a page: in a table or
    model of a collection, a data field, a narration file, the site code. So it says that no reference was found, never
    that an item may be removed. `bytes` is no space that would be freed: earlier versions count for nothing in it, and
    another item may have the same file.
  - An older server does not know the procedure (`NOT_FOUND` of the call itself).
- **A query writes nothing**, in the storage or the state directory. The conditional writes of the storage are probed
  before a change only. A local folder is opened to be read only, and one without a store stays as it is.
- **A file is named as it is meant.** The caller says whether a file is of a format the catalog knows and checks, or
  only downloaded, and nothing falls back from one to the other:
  - `{sha256, bytes, ext}` with `ext` of a known format (§4.1): an item of the kind of that format;
  - `{sha256, bytes, ext: "fwdl", original}` for any other file, or for one that did not pass the check of its format:
    an item of the kind `file`. `original` is required: the extension the file had, `[a-z0-9]{1,16}`, or `bin` for none.
  - Another `ext` is `MEDIA_KIND_UNSUPPORTED`, a missing or needless `original` `MEDIA_FILE_INVALID`. The first, and
    every refusal of a file as one of its format, names the way out ([files-api.md](files-api.md), "Files of the media
    catalog").
  - A new version is of the kind of its item (`CATALOG_KIND_DIFFERS`): a PDF cannot replace a recording. A version of
    the kind `file` may have another `original` than the one before.
- **Bytes** never travel here. A file is uploaded for the catalog first ([files-api.md](files-api.md)); an original of a
  picture that was sent whole to `/files/` counts too.
  Before a version names it, in this order: the limits of its format, as at the upload; the site's store holds
  the object (possession; the refusal `MEDIA_FILE_NOT_STORED` is the same for a file only another site has), it has that
  size, and a receipt covers its format's current check. An object without its receipt is checked then, and every object
  with `FOLIWAKE_VERIFY_EXISTING=1`; but an indexed file, a video or a `fwdl` file over 64 MiB is
  `MEDIA_FILE_NOT_VERIFIED` until its receipt is there, since reading it takes minutes: the client asks the batch check
  until it says `present`. All of it runs inside the write (§2.4), under the lease that a reset and the switch of a move
  hold too, so the bytes are there when the version is committed.
- **Requests.** Each change carries a request id of §3, made by the client, and is one entry. The changes of an entry
  follow from the input alone: the id of a new item is `as_` and the first 20 bytes, 5 bits of each, of the SHA-256 of
  `["catalog-item/1", <site>, <request id>]` as JSON. So a retry has the same payload and gets the first answer: the
  outcome, and the item as that entry left it, whatever changed it since. A request the journal already has, committed
  or as the candidate after its tip, is not checked again for duplicates, its file or the site's limit. This holds for
  24 hours, after which the id is refused (§3.2). `unchanged` writes nothing and has no record: the same request again
  is a new one.
- **After the commit** nothing hides the change. The answer is made from the state the commit left. The width and height
  of a version are `null` when they could not be read then. The first answer of a request whose item changed since is
  replayed from the journal; when that read fails, the error (`MEDIA_ANSWER_UNAVAILABLE`, retryable) says that the
  change is saved.
- **Revisions.** A change of an item names the `rev` its client saw; `CATALOG_ITEM_CHANGED` when it is another one now.
- **Exact duplicates** (the SHA-256 and format of the *current* version). `media.create` at the path of an item that
  shows the same file, and `media.addVersion` with the file the item shows, change nothing and write nothing
  (`unchanged`). The same bytes with another `original` are another file there, so a wrong one is corrected by a new
  version; to other items they are a duplicate.
  `media.create` at a free path while another item shows the same file is refused naming an item the caller may read
  (`MEDIA_DUPLICATE`), unless `allowDuplicate` is set. A version may have bytes another item also has, or an older
  version of its own.
- **The trash.** Every answer that holds an item says its `state`, and of one in the trash when it was put there and by
  whom (`trashed`).
  - An item in the trash is in no list, folder, tag count, search or suggestion, and is no duplicate. `media.list` with
    `trashed: true` lists the trash, and nothing else, with the same filters. `media.get`, `media.uses` and
    `media.resolve` answer for it by every name it has; its files are read as before (§8, §12).
  - Its path and its former paths stay its own: a create or a move to one of them is `MEDIA_NAME_TRASHED`, whatever the
    file, and the plan says `trashed`. Whose name it is, is told only to who may read that item (§9). An edit, a move or
    a new version of it is `CATALOG_ITEM_TRASHED`.
  - **A trash is refused while a page shows the item** on the live site or in the preview, as `media.uses` tells it
    (`MEDIA_ITEM_IN_USE`, with the first five pages). That is asked for a new request only, once, under the site's
    lease, in which previews and publications run too, right before the change is written. A request the journal has,
    committed or as the candidate after its tip, is finished without asking again: a server may stop between the entry
    and the root, and a preview may bind the item before the next writer adopts the entry. Such a page goes on, as
    after a rollback that brings a use back, since no byte is removed. What `media.uses` cannot know (a page never
    previewed, a working file) does not stop a trash.
  - **This refusal does not settle an earlier try.** A try without an answer may have been admitted and its entry still
    be on its way, while a preview came to show the item. A client that had one asks `media.request`, keeps the request
    id and calls the outcome unknown until an answer settles it. The refusals made from the state of the catalog alone
    do settle it: they would have stopped the earlier try too. That the item is past the named revision is
    such a refusal, and is told before its uses are looked at; a revision still to come does not pass by them.
  - Both name the `rev` their client saw. A new request for the state that is there already writes nothing
    (`unchanged`), whatever its `rev`; the same request again has its first answer, also when the item was restored
    since.
  - Nothing empties the trash. Removing items and their files is **reserved** (`item.purge`).
- **The plan** judges each file by the same rule at one state, before a byte is sent: `new`, `unchanged` (the item at
  the path shows this file), `taken` (the path names an item with another file), `trashed` (the path names an item in
  the trash), `duplicate` (another item shows it) or `refused` with its problem (a size or kind the site does not take,
  a path the caller may not use). It names an item only to a caller who may read it. It promises nothing: the create
  decides again.
- **Unknown outcomes.** An error whose change may still have been saved says so in its message. The same request sent
  again, or `media.request`, tells.
- **Tags** keep their duplicates and are sorted (§4.1).
- **Order.** `order` is `path` (the default) or `newest`: by the last change of the picture, the latest first, and items
  of one time by their path. The last change is the time of the current version (`current.at`, the time of its request,
  §3.2): a new item, a replacement and a restored version are changes. A new title, alt text, tag or path is none, since
  the picture is the one it was, and the catalog keeps no time of them. Of two changes in one second the path decides,
  and a change that was sent again later keeps the time of its request, so what was saved last is not always first. In
  the trash the time is that at which an item was put there.
- **A missing alt text.** With `withoutAlt: true` a list has only pictures nobody gave an alt text: they have none, or a
  map without a language. A file of another kind needs none and is never among them. An empty text was saved on purpose
  and says that the picture is decoration, so such an item is not among them. A map without a language is also how an
  edit takes a description away; the dashboard sends it when the text is cleared, and an empty text only when somebody
  marks the picture as decoration. A text in one language is an alt text: which languages a site needs, the catalog does
  not know.
- **Cursors** name the place a list goes on after, its path or its time and path, with a digest of its site, filters and
  order; one of another list is refused (`CURSOR_INVALID`). An item that gets another place between two pages can be
  missed or seen twice: by path one that is renamed, by `newest` one that gets a new version, which then is at the top.
- **Cost.** A list filters and sorts all items of the state in memory, in either order.
- Nothing a file says about itself is answered but its width and height; EXIF is never read out.

## 12. Browser sessions

A person signed in to the dashboard uses the catalog with the rights of the account. The session's cookie alone is never
enough: every request, reads included, carries the session's CSRF header and comes from the dashboard's own origin (`403
CSRF`, `403 ORIGIN_REJECTED`). So a page on another host, also a live or
preview host of the same domain, cannot make the browser send anything here. The one request without the header is that
of a player, below; there the browser itself says that a page of the dashboard sends it.

- **Core procedures** of §11, at `/api/rpc` of the dashboard's listener.
- **An original** is sent to the site as to the files API ([files-api.md](files-api.md), "Originals"), with `files.write`.
- **Any file for the catalog** is uploaded as with a sign-in key ([files-api.md](files-api.md), "Files of the media
  catalog"), with `media.write`: the batch check, a whole file, the parts of an upload session, its state, its end and
  its cancelling. The same rule judges the files. An upload belongs to the account that began it, not to the browser
  session: who signs in again goes on with it, and to anybody else it is `404 UPLOAD_UNKNOWN`. Nothing is read there.
- **A thumbnail** is read by item and version, never by hash:

  ```http
  GET /api/sites/<site>/media/items/<item id>/versions/<n>/thumb/<grid|detail>      (media.read)
  ```

  WebP, at most 320 (`grid`) or 1,600 (`detail`) pixels on the long side, turned as the picture is shown, never
  enlarged, without any metadata. Of an SVG it is the SVG itself, with its headers of §8.3. The access check of §9 comes
  first, for the item as it is now; then the version is looked up (`404 MEDIA_VERSION_UNKNOWN`), then its original
  (`404 MEDIA_ORIGINAL_MISSING`). `Cache-Control: private, no-cache` with an `ETag`: the browser keeps the picture and
  asks every time, and the check is made before a `304` too, so a right that was taken away ends at the next request.
- Thumbnails are made at the request and not stored.
- **A picture to look at closely** is the `detail` thumbnail; there is no larger profile, and the original is not used for
  it. An SVG is the original itself. Any other image of up to 1,600 pixels is shown with all its pixels, which covers
  drawn signs and scenes made for the web; a larger one is reduced, and the dashboard says so with both sizes. It is a
  lossy copy (WebP, quality 80) and promises nothing about single pixels: thin lines and their colours can differ from
  the original. Who has to judge them opens the original.
- **An original** is read by item and version, never by hash, at the address the API has for it (§8), on the dashboard's
  own listener:

  ```http
  GET /api/sites/<site>/media/items/<item id>/versions/<n>      (media.read)
  ```

  The same people may read it as through the API: everybody with `media.read` on the site. The answer and the refusals
  are those of §8, for a file of every kind; the limit of 1,200 requests a minute counts an account. At most four
  pictures are on their way at once in a server process, those asked for with a sign-in key among them; the next ones
  wait. A file of another kind may take long, so it waits for no turn and takes none. A client that goes away, or takes
  no byte for 30 seconds, ends its request, the read from the storage included. This is the engine's authenticated API:
  §8 holds, and no origin, broker or preview host reads a private key.
- **A recording or a video is played** from the same address by an `<audio>` or a `<video>` element, which can send the
  cookie but no header. A
  `GET` of a version without the CSRF header is taken when the browser says all of this of it: `Sec-Fetch-Site:
  same-origin`, `Sec-Fetch-Dest: audio` or `video`, and no `Origin`. No page can set these headers, and another host of
  the same domain is `same-site`. A browser that does not send them, which includes every browser on a plain `http`
  address other than the computer's own, gets `403 CSRF`. No other route takes a request so, thumbnails and downloads by
  hash included.
  - The session, the access check of §9, the limits and the bounds are those of any read of an original.
  - A recording (the kind `audio` of the engine's kinds registry) and a video have the `Content-Type` of their format in
    this answer, `audio/mpeg` and `video/mp4`; the other headers of §8.1 stay. An `<audio>` element gets recordings only
    and a `<video>` element videos only. A request with a sign-in key is never that of a player. A file of any other
    kind is refused, `422 MEDIA_KIND_UNSUPPORTED`, also one that is only downloaded and whose `original` is `mp3` or
    `mp4`.
  - An element is not told why it got nothing. So the dashboard asks for the first byte itself, with the CSRF header and
    `X-Foliwake-Player: 1`: a request of a session with that header is answered as that of a player, its refusals
    included. The header stands for no check, and alone it opens nothing.
- **A model is looked at** from the same address too, read by the page as a download is, with the CSRF header. Such an
  item is a file that is only downloaded (`file`) whose version has `original: glb`; the server knows no kind for it and
  answers as for any other. The page reads up to 50,000,000 bytes, when a person asks, checks the file and draws it
  itself. Nothing a model names outside its own bytes is requested, and it needs nothing of the Content-Security-Policy
  of the dashboard: no `connect-src` for `blob:`, no WebAssembly.
- **A drawing, a text and a PDF are looked at** from the same address in the same way, and the server knows nothing of
  it. Which viewer a version has is decided by its kind (`text`, `geojson`), or for a `file` by its `original`: `svg`,
  `pdf`, and the extensions of text. What is in the file is not trusted:
  - An SVG, up to 5,000,000 bytes, is shown by an `<img>` from a `blob:` address of the type `image/svg+xml`. A browser
    runs no script in it and requests nothing it names. Its markup is never put into the page. The address is given back
    as soon as the drawing is drawn, so it cannot be opened as a document, which would have the dashboard's origin.
  - Of a text the first 64,000 bytes are asked for, by a range, and shown as characters. HTML and scripts are text here
    too.
  - A PDF, up to 50,000,000 bytes, is read when a person asks, and shown by the browser's own viewer in an `<iframe>`
    from a `blob:` address. The page checks that the file begins with `%PDF-` and sets the type `application/pdf`
    itself. A file that says it is a PDF and is a page is refused.
  - Over the whole window it is the same element as in the details, so nothing is read again.
- **The Content-Security-Policy of the dashboard** is `default-src 'self'; img-src 'self' blob:; frame-src blob:;
  frame-ancestors 'self'`.
  - `frame-src blob:` is there for the PDF. Only a script of the dashboard can make such an address, and no address of
    the network can be framed. The PDF viewer is the one place of the dashboard with a frame, and gives it the type
    `application/pdf` only.
  - `frame-ancestors` is `'self'`: a `blob:` document takes the policy of its page over, and with `'none'` Safari shows
    no PDF. No other origin can frame the dashboard, and by `frame-src` it cannot frame itself.
