# @foliwake/release-formats

The small formats shared by the Foliwake publisher and delivery: access rules, query configuration, reserved paths, code file types, the strict YAML reader and host names. Pure functions, no store and no application code.

## Eligibility index, format 1 (`./eligibility`)

The stored format of the committed eligibility index: a summary, per site release and channel, of the media
files and code releases its committed chain made eligible (on the preview channel, code releases of migration
previews only), so the origin can prove or refuse an asset with a constant number of store reads. This module
is the format only: build, merge, strict parse, lookup and the packed in-memory forms. **Nothing in the engine
calls it yet**: the publisher, the origin, and the backfill, verify and repair commands will use it in later
changes, which also amend `docs/contracts/releases-delivery.md`. Until then this section is the format's
reference.

**Objects.** All canonical JSON (`canonicalBytes`), create-only.

| Object                      | Key (planned)                    | Fields beside `schema`                             |
| --------------------------- | -------------------------------- | -------------------------------------------------- |
| root `eligibility-root/1`   | `eligibility/sha256/<hex>`       | `site`, `channel`, `sets`                          |
| shard `eligibility-shard/1` | `eligibility/sha256/<hex>`       | `set`, `bits`, `shard`, `members`                  |
| head `eligibility-head/1`   | `eligibility/heads/<sr id>.json` | `site`, `channel`, `site_release`, `root`, `epoch` |
| release field               | in `site-release/1`              | `{ epoch, root }` or `{ epoch, unindexed }`        |

A set of a root is `{ count, bits, shards }` with exactly `2^bits` places, each a digest or `null` (empty).
Shard members are sorted, unique and never empty. `unindexed` is `"overflow"` or `"damaged_base"`. The preview
channel keeps the same objects under `preview/eligibility/…`. A head record is written by backfill, for a
release without a root: one written before the index, or a rootless one it gives a root of the same epoch.

- **Sets.** A live root has exactly `code` and `media`; a preview root `code`, `media` and `preview/media`.
  A media member is the stored file name `<64 hex>.<ext>`, extension kept whole (one hash under two extensions is
  two members). A code member is a code release id `cd_` + 32 to 64 hex digits, odd counts included.
- **Shard number.** The first `bits` bits of the member's hex (the file's hash; the digits after `cd_`).
- **A pure function of the sets.** No time, no release id, no epoch in a root: the same sets give the same bytes,
  whatever their order, batching or writer. `mergeEligibilityIndex` gives the bytes of a full build of the
  union when its base is the canonical root of its set (what `verify` will check). Its additions are arrays:
  a merge that answers `needs_shards` is called again with the same additions and the shards it asked for.
- **Layout rule.** `bits` is the smallest `b` in 0..13 with `count <= 1024 * 2^b` (or `b = 13`) and every shard
  at `b` at most 256 KiB. Sets only grow along a chain, so `bits` only grows.
- **Ceilings.** Shard 256 KiB, root 2 MiB, head record 4 KiB. A set with no valid layout, or a root over its
  ceiling, is **overflow**: the build returns no root and no shard (never a partial index) and an
  `ELIGIBILITY_INDEX_OVERFLOW` diagnostic; the publisher then writes `{ epoch, unindexed: "overflow" }`.
  `ELIGIBILITY_INDEX_NEAR_LIMIT` warns at 13 bits, or when the largest shard at 13 bits passes half its ceiling.
  A build checks the whole set. A merge checks the width of every set and the largest shard of the places it
  changed; `eligibilityWarnings` gives the complete answer for whole sets. A merge reads the places its
  additions fall into, and every shard of a set it splits.
- **Strict parser.** Size first, then the digest asked for (roots and shards; a head record has none), canonical
  bytes (refusing spacing, duplicate keys and non-integer numbers), the schema, exact fields, and the reader's
  context: site and channel for a root and a head record, set, width and place for a shard (a cached shard
  offered for another place is refused). An unknown schema or set name is `unknown_format`. Any refusal means
  "fall back to the walk"; a damaged shard is never read as empty. A root or shard parsed without a digest is a
  caller error (`TypeError`), never an unchecked read.
- **Packed forms.** A media shard packs into 32-byte hashes, an extension index per row and the shard's
  extension strings; a code shard into 33-byte rows (digits left-aligned in 32 bytes, then the digit count), so
  `cd_<32 digits>` and the same digits with a trailing `0` stay two ids. `holdShard` parses shard bytes against
  their digest and place and keeps the packed form bound to both; `heldLookup` answers `other_place` for any
  other place.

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
