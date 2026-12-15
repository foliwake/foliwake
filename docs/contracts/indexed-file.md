# Indexed file, format 2 (`.fwix`)

Status: **draft.** Implemented by `@foliwake/indexed-file` ([packages/indexed-file](../../packages/indexed-file)).
The format is frozen only after the hostile-input tests, the independent decoder and the large benchmarks pass;
until then a change may still break files written today. Geo keys (§4.2) stay draft until their search rules are
tested.

An indexed file holds many records sorted by key in one static file. A reader opens it with one HTTP Range
request of at most 65 536 bytes and finds a record with at most two more. No server code and no database run at
read time.

- **Deterministic.** The bytes are a pure function of the records, the meta (key spec, payload kind, columns,
  primary key, tag), the block size and the writer profile (§9).
- **Strict.** A reader refuses what this document does not allow. No field is skipped "for later".
- **Bounded.** Every size has a ceiling that a reader checks before it requests or allocates bytes.
- **Lossless.** A payload comes back byte for byte.

File extension `.fwix`. Media type `application/vnd.foliwake.fwix` (proposed; not registered).

## 1. Terms

- **Record**: a key (a byte string) and a payload (bytes).
- **Block**: whole records in key order, compressed as one gzip member.
- **Index page**: entries in key order that give each child's first key and compressed size, compressed as one
  gzip member. The **root** is the first page; with two levels its children are **leaf** pages.
- Integers of the header and of gzip trailers are little-endian; lengths, sizes and counts elsewhere are varints
  (§5.1); integer key parts have their own big-endian encodings (§4.1).

## 2. Layout and header

### 2.1 Layout

```text
offset 0   header            96 bytes
           meta              canonical JSON, 2 to 8 192 bytes
           root index        one gzip member          header + meta + root <= 65 536 bytes
           leaf index pages  gzip members, back to back (none with one level)
           data blocks       gzip members, back to back
end        nothing after the last block
```

Each section starts where the one before ends; no offset is stored. One bounded request (`bytes=0-65535`) opens
every file and reads header, meta and the whole root.

### 2.2 Header (96 bytes)

| Offset | Size | Field | Rule |
|---|---|---|---|
| 0 | 8 | magic | ASCII `FWIXFILE` |
| 8 | 2 | version | 2 |
| 10 | 2 | header bytes | 96 |
| 12 | 2 | compression | 1 = gzip, one member per page or block (§5.2) |
| 14 | 2 | key width | 0 = variable; 1 to 64 = every key has this many bytes; equals the meta's key spec (§4) |
| 16 | 2 | index levels | 1 or 2 |
| 18 | 2 | flags | 0 |
| 20 | 4 | block size | a power of two from 4 096 to 1 048 576 |
| 24 | 4 | meta bytes | 2 to 8 192 |
| 28 | 4 | root bytes | compressed; at least 20 |
| 32 | 8 | leaf bytes | compressed, all leaf pages; 0 with one level |
| 40 | 8 | data bytes | compressed, all data blocks |
| 48 | 8 | record count |  |
| 56 | 8 | block count |  |
| 64 | 4 | leaf count | 0 with one level |
| 68 | 4 | longest key | 0 in an empty file; else 1 to 1 024, and equal to the key width when that is not 0 |
| 72 | 8 | file size | `96 + meta + root + leaf + data`, and the real size of the file |
| 80 | 4 | meta CRC-32 | of the meta bytes |
| 84 | 8 | reserved | 0 |
| 92 | 4 | header CRC-32 | of bytes 0 to 91 |

CRC-32 is the CRC of gzip (IEEE 802.3). A reader checks, in this order: magic (`NOT_FWIX`), version
(`UNSUPPORTED_VERSION`), header bytes, compression, flags, reserved bytes, header CRC, then §2.3 (`DAMAGED`).

### 2.3 Arithmetic, before anything is allocated

- An 8-byte field above 2^53 − 1 is refused. Sums are exact integers below 2^53.
- `gzipBound(n) = n + 5 × (floor(n / 65 535) + 1) + 18`, the **acceptance cap** of this format: a member that
  states `n` inflated bytes has at most `gzipBound(n)` bytes (§5.2): at least the size of `n` bytes in stored
  deflate blocks plus gzip framing (5 bytes more when `n` is a positive multiple of 65 535). It is a rule of the
  format, not a property of every valid deflate stream; the writer profile (§9) falls back to stored blocks when
  its compressor would pass it. Below, the caps of whole sections use `gzipBound` of the largest inflated size a
  member of that section may state.
- A data block inflates to at most 1 048 576 bytes (`maxBlock`), whatever the block size, because one record may
  be that large. So a data block is at most `gzipBound(1 048 576) = 1 048 679` bytes compressed.
- A leaf page inflates to at most the block size, so it is at most `gzipBound(block size)` compressed.
- The root inflates to at most 262 144 bytes.
- `96 + meta bytes + root bytes <= 65 536`.
- `20 × block count <= data bytes <= block count × 1 048 679`.
- `20 × leaf count <= leaf bytes <= leaf count × gzipBound(block size)`; `leaf count <= block count`.
- `block count <= record count <= block count × 524 288` (a record has at least 2 bytes).
- One level: leaf bytes 0 and leaf count 0. Two levels: leaf count at least 1.
- **Empty file**: record count 0 if and only if block count 0, data bytes 0, longest key 0 and one level. The root
  is a page with zero entries (§7.1). A lookup answers nothing.
- A file with records has blocks, data bytes and a longest key above 0.

## 3. Meta

Canonical JSON (§6.1), at most four levels deep. Unknown fields are refused; all are required unless marked.

```json
{
  "columns": [
    { "name": "id", "type": "string" },
    { "name": "lat", "type": "decimal" },
    { "name": "lng", "type": "decimal" }
  ],
  "format": "fwix/2",
  "key": [
    { "bits": 28, "lat": "lat", "lng": "lng", "name": "cell", "scheme": "geohash-bits/1", "type": "geo" },
    { "name": "id", "type": "string" }
  ],
  "payload": "row-json/1",
  "tag": "stores-near/1",
  "writer": "fwix-writer/1"
}
```

| Field | Rule |
|---|---|
| `format` | `"fwix/2"` |
| `key` | 1 to 8 key components (§4), names unique |
| `payload` | `"row-json/1"`, `"row-json-group/1"` or `"bytes"` |
| `columns` | required with the two row payloads, absent with `bytes`: 1 to 256 `{"name", "type"}`, names unique |
| `primaryKey` | only and always with `row-json-group/1`: 1 to 8 unique columns of type `string`, `date`, `int` |
| `tag` | the application's name for the content: 1 to 64 of `a-z 0-9 . / -`, starting with a letter or digit |
| `writer` | the writer profile (§9): `[a-z0-9][a-z0-9-]{0,31}/[1-9][0-9]{0,5}` |

- A name (column, key component, coordinate) is 1 to 64 UTF-16 code units of text (§6.1) without control
  characters (U+0000 to U+001F, U+007F to U+009F).
- Column types: `string`, `int`, `decimal`, `bool`, `date`, `datetime`, `json` (§6.2).
- The writer stores no build time, host name, source address or path of the building machine.

## 4. Keys

A key is a byte string of 1 to 1 024 bytes. Keys are unique and sorted by plain byte comparison (shorter first
when one is a prefix of the other).

### 4.1 Components

| Type | Bytes | Value | From a column of type (row payloads) |
|---|---|---|---|
| `string` | UTF-8 of text (§6.1); variable | text | `string`, `date` |
| `hash64` | 8, big-endian | 16 lowercase hex digits (a precomputed 64-bit hash) | `string` |
| `u64` | 8, big-endian | an integer from 0 to 2^53 − 1 | `int` |
| `i64` | 8, big-endian, sign bit flipped | an integer from −(2^53 − 1) to 2^53 − 1 | `int` |
| `u32` | 4, big-endian | an integer from 0 to 2^32 − 1 | `int` |
| `bytes` (`"width": N`, 1 to 64) | N raw bytes | bytes | none: `bytes` payload only |
| `geo` (§4.2) | 8, big-endian | a point | two `decimal` columns |

Byte order equals numeric order for the integer types. A reader checks the structure of **every** key it reads,
in the index and in the blocks, against the key spec: `string` parts are text (§6.1) and correctly escaped and
ended (§4.3), `u64` is at most 2^53 − 1, `i64` within ±(2^53 − 1), the bits of a `geo` part below its cell are 0,
the fixed parts have their widths and nothing follows the last part. The writer refuses keys that break these
rules.

**Key width.** When every component has a fixed size, the key width is their sum (at most 64) and every key has
it; then neither records nor index entries store a key length. Otherwise the key width is 0.

### 4.2 Geo cells `geohash-bits/1` (draft)

`{"type": "geo", "name": <cell name>, "scheme": "geohash-bits/1", "bits": B, "lat": <column>, "lng": <column>}`.
`B` is even, 2 to 60. The cell name is not a column name; `lat` and `lng` are two different names. With row
payloads they are `decimal` columns; with `bytes` they are labels only (the builder computes the cells).

- Longitude in `[−180, 180]`, `180` counts as `−180`; latitude in `[−90, 90]`.
- `x = min(floor((lng + 180) / 360 × 2^(B/2)), 2^(B/2) − 1)` and
  `y = min(floor((lat + 90) / 180 × 2^(B/2)), 2^(B/2) − 1)`, in IEEE double arithmetic in this order (the
  minimum catches the largest doubles below 180 and 90, which round up to the edge); a cell holds its west and
  south edges, and the top row also latitude 90.
- The cell number interleaves the bits of `x` and `y` from the most significant, longitude first.
- The component is the cell number in the top `B` bits of 64, the rest 0, big-endian.
- Coordinates in a row are `decimal` text (§6.2), read as the nearest double.

### 4.3 Composite keys

A key of one component is that component alone; a one-component `string` key is its raw UTF-8 and is not empty.
A key of several components is their bytes back to back, where every `string` part has `0x00` written as
`0x00 0xFF` and ends with `0x00 0x01`. So the encoded order is the order of the tuples, component by component,
and a scan can use a prefix of the components.

## 5. Records and blocks

### 5.1 Varints

Unsigned LEB128, shortest form (no final `0x00` byte after another byte), at most 8 bytes, value at most
2^53 − 1.

### 5.2 gzip members

Every page and block is exactly one gzip member:

- the 10-byte header `1f 8b 08 00 00 00 00 00 00 ff` (deflate, no flags, no name, no time, system unknown);
- one raw deflate stream (RFC 1951);
- an 8-byte trailer: CRC-32 and size of the inflated bytes, little-endian;
- the member ends exactly at the size its parent gives. No second member, no trailing bytes.

A reader checks the header itself; checks the stated size against the cap of what it inflates (§2.3) and the
member's length against `gzipBound` of the stated size, before it allocates; inflates the middle as raw deflate
that must end exactly before the trailer and produce exactly the stated size; and checks the CRC-32.

Deflate streams follow RFC 1951 with zlib's rules: block type 3 is refused; a stored block's length must match
its complement; a dynamic block has at most 286 literal/length codes and 30 distance codes; the code-length code
is complete; a literal/length or distance code that is over-subscribed is refused, and one that is incomplete is
accepted only when it is a single code of length 1, or, for the distance code, when it has no codes at all (a
block of literals only); a code that is not in the set, a length symbol 286 or 287, a distance symbol 30 or 31
and a distance before the start of the output are refused. As in zlib, length symbol 284 with all five extra bits
set means length 258 and is accepted (RFC 1951's table lists 227 to 257 for it; deflate writers use 285).

### 5.3 Records and blocks

A record is `[key length, varint, only when the key width is 0]` `key` `payload length, varint` `payload`, at
most 1 048 576 bytes in all.

A block holds whole records in strictly rising key order and is not empty. Its first key is the key its index
entry lists, and every key lies inside the block's interval (§7.2). Nothing is left over after the last record.

## 6. Payloads

### 6.1 Canonical JSON

RFC 8785 (JCS) with stricter rules:

- strings and object keys are **text**: well-formed Unicode, every code point **assigned in Unicode 15.1**
  (general category other than `Cn` in that version; the list is `vectors/unicode-assigned.json`), in NFC. The
  repertoire is pinned, so every implementation accepts the same text; NFC never changes for assigned code points,
  so every implementation with Unicode 15.1 or later computes the same NFC. A later format or profile version may
  move the pin;
- a number is finite and not −0, and is written as ECMAScript writes it (a safe integer, or a double that prints
  and parses back to itself);
- object keys appear once, sorted by UTF-16 code units; no white space.

A reader checks canonical form by writing what it parsed again and comparing the text. That also refuses
duplicate keys, other number spellings, escapes JCS does not use, a byte order mark and invalid UTF-8.

### 6.2 `row-json/1`

One canonical JSON object with exactly the columns of `meta.columns`, at most 17 levels deep. Each value is
`null` or of its column's type:

| Type | Value |
|---|---|
| `string` | a JSON string |
| `int` | a safe integer |
| `decimal` | a string `-?[0-9]{1,40}(\.[0-9]{1,40})?`, as written in the source |
| `bool` | `true` or `false` |
| `date` | a string `YYYY-MM-DD`, years 0000 to 9999, a real day of the proleptic Gregorian calendar |
| `datetime` | `<date>THH:MM[:SS[.f]]`, then `Z` or `±HH:MM`; hours 00–23; minutes, seconds 00–59; `f` 1–9 |
| `json` | any canonical JSON value |

### 6.3 `row-json-group/1`

A canonical JSON array of one or more `row-json/1` objects, at most 18 levels deep, in strictly rising order of
their **primary-key bytes**: the key encoding (§4) of the `meta.primaryKey` columns, `int` as `i64` and `string`
and `date` as `string`. No two rows share a primary key.

### 6.4 `bytes`

Any bytes. The application's code owns their meaning and their check.

### 6.5 Key and payload agree

For the row payloads, the key computed from the payload (§4.1, from each row of a group) equals the record's key
exactly. A key column that is `null` cannot give a key and is refused.

## 7. Index

### 7.1 Pages

A page is a varint entry count, then entries in strictly rising key order, then nothing.

- **Entry whose child is a data block** (a leaf page, or the root of one level): `[key length]` `first key of the
block` `compressed size of the block`.
- **Entry of the root of two levels**: `[key length]` `first key of the leaf page` `compressed size of the leaf
page` `block count under it` `compressed size of all blocks under it`.

`[key length]` is a varint, present only when the key width is 0. Sizes and counts are varints.

A page stores no offset. A child's offset is the running sum of the sizes before it in its section, so child
spans can neither overlap nor leave a gap:

- One level: the root has `block count` entries; their sizes sum to `data bytes`.
- Two levels: the root has `leaf count` entries; leaf sizes sum to `leaf bytes`, block counts to `block count`,
  block bytes to `data bytes`. A leaf has exactly the block count of its root entry, and its sizes sum to that
  entry's block bytes. The blocks of a leaf follow those of the leaf before it.
- Each block size is from 20 to 1 048 679; each leaf size from 20 to `gzipBound(block size)`; a block count under
  a leaf is at least 1 and its block bytes from `20 × count` to `1 048 679 × count`.
- No page is empty, except the root of an empty file, which is the single byte `0x00`.

### 7.2 Intervals

A child's interval runs from its first key, inclusive, to the next entry's first key, exclusive; the last child
of a page inherits the end of its page's interval; the root's interval has no end. The first key of a child is
exactly the key its parent lists, and **every** key in a child lies inside the child's interval. A reader checks
this for every page and block it reads, not only for the first key. Keys therefore rise across the whole file.

### 7.3 Shape

A reader checks the caps of §2.3 and §7.1; the packing below is the writer profile's rule (§9) and is not
checked by readers:

- Leaf pages are packed with the block rule (§9) under the block size, the entry count counted.
- **One level** when the single page of all block entries inflates to at most 262 144 bytes and
  `96 + meta + its compressed size <= 65 536`. Otherwise two levels.
- Two levels whose root inflates past 262 144 bytes, or does not fit the opening window compressed, cannot be
  written: the writer stops with "use a larger block size". No file needs a second request to open.

## 8. Reading

### 8.1 A lookup

A reader of a range source checks, in this order, and refuses with `DAMAGED` unless another code is named:

1. **The open read**: exactly `min(65 536, size)` bytes at offset 0. The file size in the header equals the
   source's size.
2. **Header**: §2.2 and §2.3.
3. **Meta**: CRC, canonical form, the fields of §3, the key width; the tag against the tags the caller accepts
   (`INCOMPATIBLE_TAG`).
4. **Root**: the member (§5.2, cap 262 144), then the page (§7).
5. **A leaf page**: exactly its size at its offset; the member (cap: the block size); the page with its counts,
   sums and interval.
6. **A block**: exactly its size at its offset; the member (cap 1 048 576); the records (§5.3) and the interval.
7. **A returned record**: its payload (§6) and key agreement (§6.5).

A read that returns fewer or more bytes than asked is refused. The HTTP rules of a browser reader (status 206,
`Content-Range`, no `Content-Encoding`, streamed bodies with a byte cap) belong to that reader, not to this
format. A Foliwake site sends a file over 8 MiB only by ranges with both ends, of at most 2 MiB each
(releases-delivery.md §8.6.8). Every single read above fits: the largest is one compressed block (§10). A reader that
joins neighbouring blocks into one read keeps it within 2 MiB.

### 8.2 The whole check

One pass in index order: the head as in §8.1, then, for two levels, each leaf page followed by its blocks (for
one level, the blocks), each checked as in §8.1, every payload checked, and at the end the record count and the
longest key equal the header's. Memory is bounded by one leaf page and one block.

The head check (steps 1 to 4 of §8.1 alone) says nothing about the leaf pages and the blocks: a file with a good
head and a damaged block passes it. It may refuse a file early; it never accepts one. The engine accepts a `.fwix`
file only after the whole check ([content-components.md](content-components.md) §5.3). Time is bounded by the caller:
a block of a kilobyte can inflate to 1 MiB, and one block can take seconds in a single call, so a checker that takes
files from others stops at a total of unpacked bytes, runs apart from what must stay responsive, and has a deadline.

### 8.3 What the checks do not give

- **CRC-32 finds accidents, not attackers.** Someone who can change the bytes a reader gets can write a block
  with a valid CRC, the right first key and wrong rows.
- **Trusted origin.** The file is assumed to come from the same origin as the page and the script that reads it,
  over TLS. Whoever can replace a block can replace that script. Under this assumption the checks are for
  damaged files, wrong ranges and resource limits.
- Format 2 has **no authenticated block digests**. Reading a `.fwix` from a less trusted origin than its page
  needs a later version with a digest per child in the index.

## 9. Writer profile `fwix-writer/1`

Readers accept any file that follows §2 to §7; the profile fixes the choices that decide the bytes, so the same
records always give the same file:

- canonical JSON as in §6.1;
- the key encodings of §4; duplicate keys are refused;
- **the block rule**: records are added in key order; a block is closed when the next record would pass the block
  size; a record larger than the block size gets a block of its own; no block is closed for any other reason;
- leaf pages packed by the same rule, the entry count counted; the one-level and two-level rule of §7.3;
- the gzip header of §5.2;
- deflate by **fflate 0.8.3** (MIT licence, pure JavaScript), `deflateSync` with `level: 6, mem: 8`; when the
  member would be larger than `gzipBound` of its inflated size, stored blocks instead: `max(1, ceil(n / 65 535))`
  blocks of 65 535 bytes, the last one holding the rest (a multiple of 65 535 gets no extra empty block; no bytes
  get one empty block), `BFINAL` on the last, the bits that align each stored block to a byte all 0;
- the rows of a group in primary-key order (§6.3).

A change of any of these is a new profile, `fwix-writer/2`. The block rule is part of the profile, not of the
format: a reader does not refuse a file whose blocks are packed otherwise.

## 10. Limits

| Thing | Ceiling |
|---|---|
| meta | 8 192 bytes, 4 levels |
| key | 1 024 bytes; 8 components; fixed width at most 64 |
| record | 1 048 576 bytes |
| block size | 4 096 to 1 048 576, a power of two |
| inflated root / leaf / block | 262 144 / the block size / 1 048 576 bytes |
| compressed block | 1 048 679 bytes |
| opening read | 65 536 bytes |
| index levels | 2 |
| row payload depth | 17 (18 for a group) |
| file | 2^53 − 1 bytes in the format; a host's limit for `.fwix` in practice |

## 11. Golden vectors and the independent decoder

[`packages/indexed-file/vectors/`](../../packages/indexed-file/vectors) holds fixed inputs and the exact bytes
the writer produces for them: every key type, both row payloads, `bytes`, an empty file, one level and two
levels. `vectors.json` lists each file's SHA-256 and a digest of its records. The tests rebuild every vector and
compare the bytes. `fwix2_decode.py` is an independent decoder (Python, its own parser, zlib for inflation) that
checks every rule of §2 to §7 and prints the records' digest; the tests compare it with the listed one. It is a
tool for the vectors: it reads files of at most 64 MiB into memory and prints no key, payload or row. Its NFC
check uses Python's own Unicode data, which must be 15.1 or later (Python 3.13+) for arbitrary files; the vectors
hold no character newer than Unicode 6, so any Python 3 checks them.

Error codes of the reference implementation: `NOT_FWIX`, `UNSUPPORTED_VERSION`, `INCOMPATIBLE_TAG`, `DAMAGED`,
`INVALID_INPUT` (a writer's or encoder's refusal of its input). Messages name the rule and the
place; they never contain a key or a payload.
