# @foliwake/eligibility

The eligibility index of the Foliwake engine, in one package with an explicit interface: its format, the writer
that settles a release's field, the reader that proves a file eligible at delivery, and the verification. The
hosts (the publisher, the origin, the command line) reach it through one adapter each and hold no index logic.

| Entry                          | What it holds                                                       |
| ------------------------------ | ------------------------------------------------------------------- |
| `@foliwake/eligibility`        | format 1: types, constants, keys and its pure functions             |
| `@foliwake/eligibility/reader` | the coalescing and admission of index reads (one gate per process)  |
| `@foliwake/eligibility/writer` | empty for now: the writer moves in with the publisher's adapter     |
| `@foliwake/eligibility/verify` | empty for now: the verification moves in with the command's adapter |
| `@foliwake/eligibility/bench`  | benchmark internals, for the launchers under `tools/perf/` only     |

The package depends only on `@foliwake/versioned-repository/canonical`. Its production entries use no Node
built-in, so they run in a Worker; `./bench` is not production code and may. No other path of the package can
be imported. `test/core/eligibility-boundary.test.js` holds these rules. It is there
to stop accidental imports in reviewed code; it is not a sandbox against code that hides them.

## Format 1 (`@foliwake/eligibility`)

The stored format of the committed eligibility index: a summary, per site release and channel, of the media
files and code releases its committed chain made eligible (on the preview channel, code releases of migration
previews only), so the origin can prove or refuse an asset with a constant number of store reads. The format
is the package's main entry: build, merge, strict parse, lookup, the packed in-memory forms and the keys.
**Nothing in the engine calls it yet**: the publisher, the origin, and the backfill, verify and repair commands
will use it in later changes, which also amend `docs/contracts/releases-delivery.md`. Until then this section is
the format's reference.

**Objects.** All canonical JSON (`canonicalBytes`), create-only.

| Object                      | Key (planned)              | Fields beside `schema`                      |
| --------------------------- | -------------------------- | ------------------------------------------- |
| root `eligibility-root/1`   | `eligibility/sha256/<hex>` | `site`, `channel`, `sets`                   |
| shard `eligibility-shard/1` | `eligibility/sha256/<hex>` | `set`, `bits`, `shard`, `members`           |
| release field               | in `site-release/1`        | `{ epoch, root }` or `{ epoch, unindexed }` |

A set of a root is `{ count, bits, shards }` with exactly `2^bits` places, each a digest or `null` (empty).
Shard members are sorted, unique and never empty. `unindexed` is `"overflow"` or `"damaged_base"`. The preview
channel keeps the same objects under `preview/eligibility/…`. A root is trusted only through the field of a
site release, whose ID is the hash of its record; there is no other record that names a root.

- **Sets.** A live root has exactly `code` and `media`; a preview root `code`, `media` and `preview/media`.
  A media member is the stored file name `<64 hex>.<ext>`, extension kept whole (one hash under two extensions is
  two members). A code member is a code release id, `cd_` + exactly 64 lowercase hex digits; a site release id
  is `sr_` + exactly 64. One validator gives both patterns; no other length is accepted.
- **Shard number.** The first `bits` bits of the member's hex (the file's hash; the digits after `cd_`).
- **A pure function of the sets.** No time, no release id, no epoch in a root: the same sets give the same bytes,
  whatever their order, batching or writer. `mergeEligibilityIndex` gives the bytes of a full build of the
  union when its base is the canonical root of its set (what `verify` will check). Its additions are arrays:
  a merge that answers `needs_shards` is called again with the same additions and the shards it asked for.
- **Layout rule.** `bits` is the smallest `b` in 0..13 with `count <= 1024 * 2^b` (or `b = 13`) and every shard
  at `b` at most 256 KiB. Sets only grow along a chain, so `bits` only grows.
- **Ceilings.** Shard 256 KiB, root 2 MiB. A set with no valid layout, or a root over its ceiling, is
  **overflow**: the build returns no root and no shard (never a partial index) and an
  `ELIGIBILITY_INDEX_OVERFLOW` diagnostic; the publisher then writes `{ epoch, unindexed: "overflow" }`.
  `ELIGIBILITY_INDEX_NEAR_LIMIT` warns at 13 bits, or when the largest shard at 13 bits passes half its ceiling.
  A build checks the whole set. A merge checks the width of every set and the largest shard of the places it
  changed; `eligibilityWarnings` gives the complete answer for whole sets. A merge reads the places its
  additions fall into, and every shard of a set it splits.
- **Strict parser.** Size first, then the digest asked for, canonical bytes (refusing spacing, duplicate keys
  and non-integer numbers), the schema, exact fields, and the reader's context: site and channel for a root,
  set, width and place for a shard (a cached shard offered for another place is refused). An unknown schema
  or set name is `unknown_format`; there is no head record schema, so `eligibility-head/1` is one of them. Any
  refusal means "fall back to the walk"; a damaged shard is never read as empty. A root or shard parsed without
  a digest is a caller error (`TypeError`), never an unchecked read.
- **Packed forms.** A media shard packs into 32-byte hashes, an extension index per row and the shard's
  extension strings; a code shard into 32-byte rows, the bytes of the id's 64 hex digits. `holdShard` parses
  shard bytes against their digest and place and keeps the packed form bound to both; `heldLookup` answers
  `other_place` for any other place.

**Measured** (`node tools/perf/eligibility-sizes.mjs`; uniform hashes, 3- and 4-letter extensions, Apple M):

| Files   | `bits` | Shards | Mean shard | Largest shard | All shards | Root    | Packed  | Build |
| ------- | ------ | ------ | ---------- | ------------- | ---------- | ------- | ------- | ----- |
| 10,000  | 4      | 16     | 44.8 KB    | 47.8 KB       | 0.72 MB    | 1.4 KB  | 0.34 MB | 0.1 s |
| 100,000 | 7      | 128    | 55.9 KB    | 61.6 KB       | 7.16 MB    | 9.7 KB  | 3.40 MB | 0.8 s |
| 500,000 | 9      | 512    | 69.9 KB    | 75.6 KB       | 35.8 MB    | 38.1 KB | 17.0 MB | 5.0 s |

Capacity with skewed hashes depends on the length of the names. With 3-letter extensions, 3,691 media names
that share 16 or more leading bits fit one shard and 3,692 are overflow; longer extensions fit fewer. 20,000
names sharing 8 bits, the rest of their hashes uniform, lay out at 11 bits. A preview root with three sets at
13 bits, every place used, is 1.82 MB (1,818,843 bytes; ceiling 2,097,152).
