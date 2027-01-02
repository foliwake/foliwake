# Files API: batch check and uploads (file-layer slices 4c, 4d)

Routes of the engine's API listener (`foliwake server`, `src/http/files-routes.ts`), outside the 1 MB RPC. Design:
file-layer §6.1, §6.2. Clients: the `asset` commands of `@foliwake/cli` (`add`, `push`, `status`, `fetch`) and, in
this repository, `src/files/upload/client.ts` with `src/files/local/server-files.ts`, which the tests of these routes
use, and the dashboard. The last two run the same protocol (`src/files/upload/client-run.ts`).

The routes below `/files/` are for the data files of sources, and for originals sent whole. Files that become items of
the media catalog have the same routes below `/media/files/`, judged by other rules ([Files of the media
catalog](#files-of-the-media-catalog)).

Every request needs a sign-in key as `Authorization: Bearer …` whose grant has `files.write` on the site, a download
`files.read` (`admin`, `developer` and `author` roles; no CI key; an author extension's key is refused with
`KEY_FORBIDS`).
Through `foliwake server`'s one port, a request under `/api/sites/<site>/files/` with a Bearer key reaches this
listener; without one it reaches the dashboard, where a signed-in browser may use the whole-file PUT of an
[original](#originals) and the uploads [of the catalog](#files-of-the-media-catalog), with the session's cookie, its
CSRF header and the dashboard's own origin, and with the rights of its account. An `href` in an answer to a session is a
path on that origin. Every other route answers a session `404`, downloads by hash among them. A session's `DELETE` of an
upload of the catalog answers as with a key: `200` with the state of the upload, also when it was cancelled or had ended
before, and `404 UPLOAD_UNKNOWN` for one that is not known or not the account's own. At any other address of the
dashboard a `DELETE` is `405 METHOD_NOT_ALLOWED`. The site's store
must be bound to the site and pass the store's capability probe (C1–C5), as for every write (`SITE_NOT_ADOPTED`,
`SITE_BINDING_CONFLICT`, `STORE_UNSUPPORTED` otherwise). Answers are JSON; a refusal is `{"error": {"code", "message",
…}}` with its HTTP status. Rate limits per account (all keys and dashboard sessions of one person together) and server
process: 120 batch checks and whole files a minute, 600 session requests a minute (`429 RATE_LIMITED`).

A listener waits 5 minutes for a request, its body included: a part of 16 MiB needs about 0.45 Mbit/s, and takes 134
seconds at 1 Mbit/s. A proxy in front may allow less.

**Busy.** `503` with `retryAfter` in the answer and a `Retry-After` header with the same number: the same request may be
sent again after so many seconds.

- `STORE_BUSY`: the storage asked for fewer requests (its `429`). Some of the request may be done by then: a request
  makes several of the storage, and one whose answer was lost may have been done as well, so the file itself may be
  stored although nobody was told. The same request again is safe all the same. Every object is written create-only
  under the hash of its bytes, so a file that is there is found and checked and not written over; every record is
  written over the version that was read; and a part has a number of its own at the storage for each attempt, of which
  the session names one. The server sends its own small requests to the storage again by itself, and a file it spooled;
  the body of a part is read once and kept nowhere, so its client sends the part again.
- `FILE_UPLOADS_BUSY`: refused before the body was read, because the memory for [whole bodies](#whole-file) is taken or
  because too many requests wait: 64 uploads to be judged for [room on the disk](#how-a-session-travels), or 32
  requests for their turn at one spooled session. In a batch, sessions of other files may have begun; the same request
  goes on with them.
- `DOWNLOADS_BUSY` ([download](#download)): refused before a byte was sent.
- `FILE_CHECK_BUSY` ([below](#a-whole-check-without-a-verdict)): nothing is decided about the file that was to be
  checked; what the request did for other files stays.

## Batch check

```http
POST /api/sites/<site>/files/batch
Content-Type: application/json

{ "operation": "upload",
  "objects": [ { "sha256": "<64 hex>", "bytes": 91226112, "ext": "mp3" }, … ] }      // 1 to 1000
```

```json
{ "objects": [
  { "sha256": "…", "status": "present" },
  { "sha256": "…", "status": "missing",
    "upload": { "href": "https://…/api/sites/acme/files/<sha256>.mp3", "method": "PUT" } },
  { "sha256": "…", "status": "missing",
    "upload": { "href": "https://…/api/sites/acme/files/uploads/up_…", "partBytes": 16777216,
                "nextPart": 1, "parts": 6, "expiresAt": "…" } },
  { "sha256": "…", "status": "uploading", "retryAfter": 5, "progress": { "received": 2, "parts": 6 } },
  { "sha256": "…", "status": "refused", "code": "CONTENT_DATA_TOO_LARGE", "message": "…" } ] }
```

- `present`: the object `media/<sha256>.<ext>` exists with the declared size and a validation receipt says its bytes
  have that SHA-256 and passed the format's current check. An object without a receipt is read and hashed whole now,
  its format checked, and only then the receipt written; an indexed file over 64 MiB is not, see `verifying`. Nothing is
  sent.
- `verifying`, `unverified`: a stored indexed file over 64 MiB that is not accepted yet
  ([below](#indexed-files-over-64-mib)).
- `missing`: a file no larger than `partBytes` goes in one PUT; a larger one into the upload session `href`. The
  caller's own open session of the same file is answered again (resume); declared again with another size, that
  session ends (`UPLOAD_REDECLARED`) and a new one begins.
- `uploading`: another caller's session is sending the same file now (active within 10 minutes). Ask again after
  `retryAfter` seconds; when it completes the answer is `present`, or `verifying` or `unverified` for an indexed file
  over 64 MiB that is not accepted yet. A session idle for 10 minutes, expired or ended without the object is taken over
  by the next caller (its parts then fail with `UPLOAD_TAKEN_OVER`).
- `refused`, before any byte: `FILE_ORIGINAL_WHOLE_ONLY` (an image original, [below](#originals): the batch check
  never answers for one, stored or not), `FILES_NOT_ENABLED` (no `files` setting), `FILE_KIND_NOT_ALLOWED`,
  `CONTENT_DATA_TOO_LARGE` (over the kind's limit on the site), `FILE_DECLARATION_INVALID`, `FILE_TOO_MANY_PARTS`
  (more than 5000 parts: S3 numbers 10,000, retries take numbers too), `FILE_STORE_FALLBACK_LIMIT` (over 100 MiB on
  a store whose multipart completion is not create-only, which therefore spools), `FILE_SCRATCH_FULL` (the server's
  disk has no room for it beside the other uploads now, [below](#how-a-session-travels)); and for a stored object
  that fails: `FILE_STORED_DIFFERENT`, `CONTENT_DATA_INVALID`, `CONTENT_DATA_TOO_LARGE` (it unpacks too far). The type
  comes from the registry, never the client.
- `operation: "check"` (slice 4d, `foliwake asset status` and a push from a folder): the same objects, answered
  `present`, `missing` (no `upload`), `verifying`, `unverified` or `refused` only. It begins no upload session, ends
  none and claims nothing, so asking about a file never makes another uploader wait. It is not free of writes: a stored
  object without a receipt is read, checked and gets one, as above, unless it is an indexed file over 64 MiB.
- Not yet: `operation: "download"` (with pulled pointers and the dev cache), the collector's `claim` (slice 10a-1),
  `maxSiteBytes` (10a-1), takedown refusals (10b), `header` in an upload action (the caller uses its own key).

## Download

```http
GET /api/sites/<site>/files/<sha256>.<ext>          (files.read)
```

The stored object `media/<sha256>.<ext>`, whole, `Content-Type` from the registry, `Content-Disposition:
attachment`, `Cache-Control: no-store` (slice 4d, `foliwake asset fetch`). An image original is never sent by its hash
(`422 FILE_ORIGINAL_NOT_BY_HASH`, before the store is asked). Only a kind the site takes
(`FILES_NOT_ENABLED`, `FILE_KIND_NOT_ALLOWED`, `422`); `404 FILE_NOT_STORED` when the store does not hold it; `409
FILE_NOT_VERIFIED` for an indexed file over 64 MiB without its validation receipt. The caller checks the SHA-256 of
what it received before it keeps it. No ranges yet: the file of a version of a catalog item has them
([media-catalog.md](media-catalog.md) §8). A large indexed file is had whole here, or as a version of an item; a site's
own address sends it in parts only (releases-delivery.md §8.6.8).

A video, too, is sent only as a stream: `503 FILE_NOT_STREAMED` when the site's store cannot stream, here and wherever
an upload would read a stored one. A file of the media catalog that is only downloaded (`<sha256>.fwdl`) is sent
whatever the site's `files` setting says, with the headers of [media-catalog.md](media-catalog.md) §8.1, and only as a
stream: `503 FILE_NOT_STREAMED`, before the store is asked, when the site's store cannot stream. The uploads of this
section refuse such a file like any extension the site does not take; those of the catalog take it. **Its receipt is not
asked for.** Nobody checks what it holds, so a receipt says only that its bytes have the SHA-256 of its key. That was
compared before the key was written, and the caller compares it again. A version of the catalog names the file only with
its receipt all the same.

A server process sends at most 16 files at once, these and the files of catalog items that are no pictures together,
and holds at most 128 MiB of files that the storage gives only whole. Over that the answer is `503 DOWNLOADS_BUSY` with
`retryAfter` and a `Retry-After` header; the same request may be sent again. Players of the dashboard take at most 8 of
the 16 places. A storage that fails while the file is
read, or gives nothing for 30 seconds, is `503 FILE_UNREAD` before the first byte. After it the connection ends before
the answer is complete. A client that takes less than 64 KiB in 30 seconds is cut off.

The scope of a download is every stored file of an allowed kind and every file that is only downloaded, published or not
(an author may read what was uploaded for a preview); publicly a file is served only once a live release lists it.

## Whole file

```http
PUT /api/sites/<site>/files/<sha256>.<ext>
Content-Length: <bytes>            (required; at most partBytes, else 413 UPLOAD_USE_PARTS)
```

A server process holds at most 128 MiB of whole bodies at once, of files of every kind, from sign-in keys and dashboard
sessions together, counted by their declared size before a byte is read and given back when the request ends, however it
ends (one body larger than that is taken alone). Over it the request is refused at once: `503 FILE_UPLOADS_BUSY`,
`Retry-After: 5` and `retryAfter` in the answer. The completion of an upload session counts what its check holds of the
file at once: all of a picture and of a format that is checked whole, else its first bytes. So does the check of a
stored object without a receipt. What a store itself keeps in memory for a read counts too (a local folder reads an
object it keeps in one row whole): in that check, and when a file is sent whole that is stored already. The check of a
stored object waits for room, as long as a check may take, since a batch may name many of them; then the request fails
without a verdict ([below](#a-whole-check-without-a-verdict)).

The body is held in memory, its size and SHA-256 compared with the path, its format checked, then written
create-only (an existing object must hold the same bytes) and its receipt written. `200 {"status": "present",
"created": true|false}`; `422` `UPLOAD_SIZE_MISMATCH`, `UPLOAD_HASH_MISMATCH` or the format's code; nothing stored.

## Originals

An image (`jpg`, also named `jpeg`, `png`, `webp`, `gif`, `avif`, `svg`) sent to the whole-file PUT is an **original**:
bytes of the `private` key class ([media-catalog.md](media-catalog.md) §8), stored create-only at
`private/<sha256>.<ext>`, never at `media/`. No origin, read broker or public address reads that key.

- It is sent whole, also when it is larger than `partBytes`: its kind's limit bounds the body, the site's
  `files.limits.image` when it sets one, else 20 MiB, and never more than 64 MiB, the most a whole check holds, also
  when an installation's image ceiling is higher for the image pipeline (`422 CONTENT_DATA_TOO_LARGE` before the body
  is read). It needs no `files` setting: an original is no data file. So a site without `files` still takes
  originals from its members with `files.write`; nothing of them is delivered.
- Its body counts in the 128 MiB of [whole bodies](#whole-file) a server process holds.
- An original is a **still image**. Its container is walked over all its bytes before anything is decoded, never a
  partial decode, and one rule holds for every format: a container that does not end exactly at its structural end (cut
  short, bytes after the end, a malformed size, length or CRC) is `422 CONTENT_DATA_INVALID`, animated or not. A GIF is
  walked block by block to a trailer that is its last byte; a PNG chunk by chunk, each with its length and CRC, from
  `IHDR` to an empty `IEND` that ends the file; a WebP's RIFF size must be the file's and its chunks fill it, a `VP8X`
  only as the first chunk, of ten bytes with its reserved bits 0; an AVIF's top-level boxes, exactly one `ftyp` and it
  first, fill the file and hold `meta` and `mdat`, their 32- and 64-bit sizes checked, and its `ftyp` is read at the
  offsets of its own header, with room for its major brand and minor version and only whole 4-byte brands after them. A
  whole container that is an animation is `422 FILE_ORIGINAL_ANIMATED`: a GIF with more than one image, a WebP with the
  `VP8X` animation flag or an `ANIM` or `ANMF` chunk, an AVIF with an image-sequence brand (`avis`, `msf1`) or a
  top-level `moov` box, a PNG with an `acTL` chunk (APNG). Animated originals come later. A JPEG is left to the strict
  decode.
- Its check is real: the first bytes are the signature of the type the extension names, then the whole image is decoded
  on a check thread by the image pipeline's decoder, as strictly as the pipeline (a decoder warning fails it), within
  its pixel budget of 40 million pixels; the decoder must report the extension's type (an AVIF holds AV1). A refusal is
  `422 CONTENT_DATA_INVALID` (another type, damaged, cut short) or `CONTENT_DATA_TOO_LARGE` (too many pixels); nothing
  is stored. Other extensions that are no kind are
  `FILE_KIND_NOT_ALLOWED`.
- An **SVG** has no pixels: the rules and the size of [media-catalog.md](media-catalog.md) §8.3 stand in for the decode,
  on a check thread too, and its limit is 5 MB on every site. As a data file of a source an SVG is never taken.
- Its receipt keeps the **facts** the decode found, in the entry of its format:
  `{"format": "png", "checker": 1, "facts": {"image": {"width": 300, "height": 200, "frames": 1}}}`. Width and height
  are as the image is shown (its EXIF orientation applied); `frames` is always 1. Nothing of its metadata is kept.
  An upload that checked the image writes its facts again when the receipt holds others or none; if the receipt keeps
  changing under it, the upload fails retryably (`503 STORE_UNAVAILABLE`) rather than answer `present`.
- The batch check and upload sessions of this section never answer for an original (`FILE_ORIGINAL_WHOLE_ONLY`); those
  of the catalog do. A download by hash never sends one (`FILE_ORIGINAL_NOT_BY_HASH`). A catalog item names it
  ([media-catalog.md](media-catalog.md) §11), and one is read back by its item and version (§8 there); the dashboard
  reads small copies (§12 there).

## Files of the media catalog

```http
POST   /api/sites/<site>/media/files/batch                       the batch check
PUT    /api/sites/<site>/media/files/<sha256>.<ext>              a file of at most partBytes, whole
GET    /api/sites/<site>/media/files/uploads/<id>                an upload session, and so on as below
```

The uploads of files that `media.create` or `media.addVersion` will name ([media-catalog.md](media-catalog.md) §11).
Requests and answers are those of the sections around this one; the `href` of an answer is below `/media/files/` too.
They need `media.write`. There is no download here: a file of the catalog is read by its item and version. An older
server answers `404 NOT_FOUND`.

**The extension says what the caller wants**, and the server never tries another one:

- **A known format** (`jpg`, `png`, `webp`, `gif`, `avif`, `svg`; `mp3`; `csv`, `json`, `txt`; `geojson`; `fwix`;
  `mp4`): the file has to pass the check of the format and is held to its limits. The site's `files.allow` is not asked,
  since it is about the pages, and a site without the `files` setting takes these files too. One format is an exception:
  `mp4` is refused (`FILE_KIND_NOT_ALLOWED`) unless `files.allow` names `video` ([media-catalog.md](media-catalog.md)
  §8.2). The limit is the site's `files.limits.<kind>`, else the default of the kind, and never above the ceiling of the
  installation, which holds on every site.
- **`fwdl`**: a file of any content that is only ever downloaded. Nobody looks at its bytes. It has 1 to 5,000,000,000
  bytes; no setting changes that. It is stored at `media/<sha256>.fwdl` with a receipt of its own, `{"format": "fwdl"}`,
  which says that the bytes have this SHA-256.
- Any other extension is refused: `FILE_FORMAT_UNKNOWN`.

**The way out.** A refusal of a file as one of a known format never turns it into a download. Its message ends with what
the caller can do: upload the file as `fwdl`, and name it with `original`. This is so for `FILE_FORMAT_UNKNOWN`,
`CONTENT_DATA_INVALID`, `CONTENT_DATA_TOO_LARGE` and `FILE_ORIGINAL_ANIMATED` of any file that was not declared as
`fwdl`, in the answers of these routes and of `media.*` (where an unknown format is `MEDIA_KIND_UNSUPPORTED`), and for
no other code but the `FILE_KIND_NOT_ALLOWED` of a video. A client offers it by the code, and lets a person decide.

What else is different here:

- **Pictures** travel as every other file: whole up to `partBytes`, in a session above, within the limits of an
  [original](#originals). They are of the `private` class and get the facts of an original. `present` tells whoever may
  change the catalog that the store has the picture, never a byte of it. The completion decodes the picture, and holds
  it in memory within the 128 MiB of whole bodies.
- **Sessions and claims of their own.** A session begun here is unknown below `/files/`, and the other way round. The
  two do not wait for each other: the later one finds the object stored. A session is judged by the rules it began under
  at every part and at its completion, with the settings of that moment.
- **A stored `fwdl` file over 64 MiB without its receipt** (a server stopped between the two) is hashed whole, which
  takes longer than a request should. It is answered as an [indexed file over 64 MiB](#indexed-files-over-64-mib):
  `verifying` or `unverified` until its receipt is there, and has the same time for it. A completed upload has its
  receipt at once.

## A whole check without a verdict

This section is about files of at most 64 MiB; a larger indexed file is checked after the upload, apart from every
request ([below](#indexed-files-over-64-mib)). A `.fwix` file is checked whole on a thread of the server
(content-components.md §5.3) before a whole-file PUT, a completion, or a batch that finds an object without a receipt is
answered. When there is no verdict on an object, the answer of the whole request is `503`. For **that object** nothing
is stored, refused or receipted, and its session stays open with its parts. A batch looks its objects up independently,
so for **other objects** of the same batch receipts may have been written and upload sessions begun, although the answer
names none of them. The same request may be sent again: it goes on with those sessions and finds those receipts, so
their objects are not read again (with `FOLIWAKE_VERIFY_EXISTING=1` no receipt is trusted, and every stored object is
read and checked again; the receipt of an indexed file over 64 MiB is trusted).

| Code | Why |
|---|---|
| `FILE_CHECK_BUSY` | eight uploads wait for a thread already; ask again after `retryAfter` seconds (the client does) |
| `FILE_CHECK_TIMEOUT` | the check, its reads of the storage included, did not end within its time: 180 seconds, and 1 minute more for each 100 MiB of a file that needs no thread. A whole-file PUT and the completion of a spooled session have that time in all, with the write of the file and its receipt; the file may be stored by then |
| `FILE_CHECK_FAILED` | its thread ended before the check did |

A client that closes its connection ends the check it waits for. A proxy that gives up on a request does the same.

## Indexed files over 64 MiB

The whole check of such a `.fwix` file takes minutes, so the file is stored first and accepted later: by the receipt of
a completed check, and by nothing else. Until then it is never reported as `present`, sent by the download, or brought
into a release. The kind's limit on the site still holds before any byte.

- Two answers of both batch operations and of `complete` for an object that is stored with the declared size and has no
  validation receipt. It is never `present`, and a pointer to it is refused with `FILE_NOT_VERIFIED`. Its receipt is
  trusted with `FOLIWAKE_VERIFY_EXISTING=1` too.
  - `verifying`, with `retryAfter` in seconds: its whole check runs in the server process that answers.
  - `unverified`: nothing is claimed about it. With a `code` and `message` it says why: `FILE_CHECK_BUSY` (the process
    checks another large file; ask the batch with `operation: "upload"` again after `retryAfter`) or `CHECK_UNFINISHED`
    (the check ended here without a verdict: out of time, a failed read, a thread that ended). Neither says anything
    about the file.
- **The whole check** runs apart from every request. An upload starts it: `complete` when it stores the file, or when
  it finishes an open session whose object was stored before an interruption, and a batch with `operation: "upload"`
  that finds the object without a receipt, which then asks for no upload. `operation: "check"` and a repeated `complete`
  of a session that is already complete start none. The check goes on when its client leaves. One process checks one
  such file at a time, on a thread of its own, so small files are checked meanwhile.
- It hashes the object first, except when this completion itself wrote it, then reads every page, block and payload by
  ranges. It may take 3 minutes and 1 minute more for each 100 MiB (23 minutes for 2000 MiB), and unpack 1 GiB of
  records or 8 times the file, whichever is more. An object that went away or was cut short while it was read is no
  refusal: the check ends without a verdict.
- That time covers the whole verification, with writing the receipt and reading it back. When it is over the next file
  can be checked, also when the storage never answers what was asked. A receipt that is written later all the same is
  a true one: it follows a check that passed.
- **Its only lasting result is the receipt**, read back before any answer says `present`. No progress and no refusal is
  stored. The process that ran the check remembers the last 100 that ended without a receipt, for 10 minutes: it answers
  `refused` with the code and message, or `CHECK_UNFINISHED`. Another process, or the same one after a restart, answers
  `unverified`. A receipt always wins, whoever wrote it. While a refusal is remembered and the object it was found of
  is still the one that is stored, no upload of the file starts its check again: a batch with `operation: "upload"`
  answers `refused` too, and a completion that finds the file stored `409` with the code. So asking again does not
  keep other files waiting. A check without a verdict is started again by the next upload, and so is that of an object
  that was written anew or replaced. On a store that gives its objects no mark (`ETag`) every upload starts it again.
- Its parts go to the store's multipart upload, never to the server's disk. `complete` compares the digest, joins the
  parts, writes no receipt and starts the check.
- `FILE_STORE_NO_MULTIPART` refuses it, before any byte, on a store without create-only multipart uploads (a local
  folder).
- **The client** (`client-run.ts`, `client-check.ts`) sends the parts, then asks `operation: "check"` every `retryAfter`
  seconds. It calls the file stored only on `present`. A refusal and `CHECK_UNFINISHED` end its wait; `unverified`
  without a code does not, since another process may have answered. Its time for the check (the check's own limit and 5
  minutes) begins when the server took the last part, covers the completion and its recovery, and starts anew only when
  parts have to be sent again. It ends requests, answers and pauses alike: an answer that comes later does not count,
  and a server that stops answering holds nobody. Then the client fails with `FILE_CHECK_WAIT_TIMEOUT`, and the same
  command again goes on without sending a byte. When the answer to a request of the session is lost (the connection
  failed before or within it), or is a server error, it asks the batch check again, twice at most: a completion that did
  its work is found that way. A completion that answers `CHECK_UNFINISHED` ends the wait like a question does.
- **Bytes that are refused stay in the store.** Nothing bounds them yet (`maxSiteBytes` and the collector are not
  there), so give `files.write` only to people you trust with the storage.

## Upload session

```http
GET    <href>                       → { id, sha256, bytes, state, partBytes, nextPart, expiresAt }
PUT    <href>/parts/<n>             X-Part-Sha256: <64 hex>; Content-Length: the part's size → { nextPart }
POST   <href>/complete              → { status: "present", created }, or "verifying" / "unverified" (above)
DELETE <href>                       → the session's state (aborted)
```

- Parts are sent **in order**, each of `partBytes` except the last. A part out of order answers `409
  PART_OUT_OF_ORDER` with `nextPart`; a part whose bytes do not have its `X-Part-Sha256` answers `422 PART_REJECTED`
  and is sent again; a part already received with the same SHA-256 answers `200` (repeat). Two requests that change
  one session at once: one answers `409 UPLOAD_CONFLICT`; ask `GET <href>` and go on from `nextPart`.
- `complete` makes the object visible only when the whole file has the declared size and SHA-256 and passed its format's
  check; otherwise `422` (`UPLOAD_HASH_MISMATCH`, `CONTENT_DATA_INVALID`), the session is `refused` and nothing is
  stored. A format checked whole in pieces (`.fwix`) is never accepted by its first bytes; over 64 MiB it is stored and
  not accepted yet (above). An object that is already there (another upload of the file won) answers `present` with
  `created: false` when it has its receipt, or passes its check now. An indexed file over 64 MiB without a receipt is
  not checked in the request and answers `verifying` or `unverified` instead, with `created: false`, and this completion
  starts its check. `409 UPLOAD_INCOMPLETE` names the missing `nextPart`.
- A session lives 7 days (`410 UPLOAD_EXPIRED` after); one that used up its store part numbers ends
  (`410 UPLOAD_TOO_MANY_ATTEMPTS`), and the next batch check begins a new one; so does one whose store upload is
  gone (`410 UPLOAD_GONE`: the store answered `404 NoSuchUpload`, e.g. a bucket lifecycle rule removed it). The
  client begins a new session after a `410` twice at most, and counts every byte the server took in all of them.
  An ended session answers its outcome (`410`).
- A completed session answers `409 UPLOAD_COMPLETE` to a part. To `complete` it answers how its object stands now, and
  starts no check: `present` when it is accepted; for an indexed file over 64 MiB that is not, `verifying`, `unverified`
  (with `CHECK_UNFINISHED` when its check ended without a verdict here), or `409` with the code of the check that
  refused it; `409 UPLOAD_OBJECT_MISSING` when the object is gone.

## How a session travels

| Format check | Store with multipart writes (S3) | Store without (local folder) |
|---|---|---|
| `head`, `none` | parts → the store's multipart upload, running SHA-256 in the session record (spooled when a probe finds its completion not create-only) | spooled |
| `whole`, `stream` | spooled | spooled |
| `stream` over 64 MiB | parts → the store's multipart upload, then the whole check | refused |

A `fwdl` file is of the first row (`none`), a picture of the catalog of the second (`whole`).

- **Multipart**: each part streams to the store held to its size and SHA-256 (no part with other bytes is ever
  complete there) and feeds a running SHA-256 whose state is saved in the session record after each part, with the
  head bytes the format's check reads. Any server process can take the next part. Every attempt at a part gets its
  own store part number, reserved in the record first, so the completion joins exactly the attempt the record kept.
  Completion: `CompleteMultipartUpload` with `If-None-Match: *`; a refused or lost upload is aborted.
- **Uploads nobody finishes.** A store keeps the parts of an open multipart upload. So the server writes the upload down
  in `uploads/open.json` before it begins it, and strikes it out only once the store has joined the parts, dropped
  them, or says that it does not know the upload. That the session ended or its file is stored does not strike it out:
  another upload may have stored the file. What is left when the 7 days of its session are over is dropped by the next
  batch with `operation: "upload"` on the site, in either section, at most every ten minutes and 20 at a time, and again
  by later ones until the store does it. A bucket
  lifecycle rule for unfinished uploads is still needed for a site where nobody uploads any more, and for an upload
  whose server stopped between beginning it and writing its id into the session.
- **Room on the disk.** A spooled file needs room for itself and two parts, and on a local folder for the stored file
  too. The batch check refuses a file that has no room now (`FILE_SCRATCH_FULL`), and the first part reserves the whole
  need, so two uploads at once never count on the same room (`507 FILE_SCRATCH_FULL` for the one that comes second; its
  session stays open). 256 MiB of the disk always stay free.
  - A byte counts once: as reserved until the disk has taken it, and then as missing from the free disk. A part that was
    announced and has not arrived, and bytes that wait in memory for their write, are still reserved. One upload is
    judged at a time, and what others write while the disk is asked is taken off its answer. Where it cannot be told
    whether a byte is written it counts twice, so an upload may be refused although it would just fit. A disk that does
    not answer within 10 seconds has no room; it is asked once, and all who wait for it have that outcome. A request
    whose client leaves while it waits reserves nothing, and gives back what it holds.
  - A part and a completion hold the reservation while they work, however long. It lapses when the upload is idle for 10
    minutes. The next request that writes, a completion too, asks for the room again, and may answer `507`; the parts
    that are there stay, and the same request may be sent again later.
  - Completions of one session run one after the other: the second waits, finds the file stored and answers so. So one
    reservation is never used for two copies.
  - Reservations are of one server process: another one on the same disk is not known, and after a restart the session
    begins again from its first part and reserves anew.
- **Spool**: parts go to the server process's own scratch folder
  (`<site state folder>/uploads/process-<random>/<session>/<n>.<sha256>.part`, made when the process starts and
  shared with no other process; kept only when the part has its declared size and SHA-256, so an attempt the record
  did not keep replaces nothing); `complete` hashes and checks the whole file (a `whole` format in memory, at most 64
  MiB; a `stream` format, `.fwix`, read again in windows of 4 MiB by a check thread, every block of it), then streams it
  to the store create-only. A request that reaches a server process without those parts rolls the session back to the
  first missing part. A completion that died after the object was written completes on any process: a session with every
  part whose object exists needs no parts. The client (`src/files/upload/client-run.ts`) bounds its part requests and
  fails with `UPLOAD_NO_PROGRESS` when processes keep losing each other's parts; a deployment with several server
  processes needs sticky routing per upload session to avoid such rollbacks. A session's scratch space in one process is
  at most
  the file and two parts, counted from an in-memory ledger of its folder, not from listing it: every byte the process
  may still hold there is charged, from a reservation the count admitted (`409 SPOOL_FULL` when others in the process
  hold the space) until its file is unlinked and nothing holds it open. Within the process, reserving, putting a part in
  place, pinning, pruning and removing take turns per session. A part an attempt has not recorded yet, or a completion
  is reading, is pinned (only in its turn, once found still there) and never unlinked: pruning skips it, and ending the
  session dooms it, so the last one to let go unlinks it. A part is never renamed over. A part this folder still holds
  (kept before a rollback on another process) is not written again: the body sent again is checked against its size and
  SHA-256. A part the record does not name and nobody pins (an attempt that lost, a rollback) goes at the session's next
  count. Ending a session stops its attempts in progress (`409 UPLOAD_CONFLICT`); a removed reservation is never made
  again. Another process removes a session folder that a process left behind once nothing in it is newer than the 7-day
  session lifetime and a day, one session folder at a time, and the process folder only when it is empty.

## Sessions belong to their uploader

Only the principal that began a session uses its address: to anyone else every session route answers `404
UPLOAD_UNKNOWN`. Another caller of the same file waits through the batch check (`uploading`) and takes an idle
session over only through its claim. A session record that is not one this engine wrote (its id, parts or hashes) is
an integrity failure and never used, so no record names a local path the engine did not make. The client sends its
key only to addresses on the origin it was given (`UPLOAD_FOREIGN_ADDRESS`), and counts a whole-file PUT or a
completion as stored only when the answer says `present` (`UPLOAD_UNEXPECTED_ANSWER`).

## Records in the site's store

| Key | What |
|---|---|
| `uploads/<id>.json` | a session: file, mode, parts (size, SHA-256, store part and token), running hash, head, state |
| `uploads/claims/<sha256><ext>.json` | which session uploads that file now (a second uploader waits); `uploads/claims/catalog-<sha256><ext>.json` for the media catalog |
| `uploads/open.json` | the multipart uploads open at the store, by session, with the time each session ends; and those no session names |
| `file-facts/v1/<sha256>.json` | validation receipt: the formats the bytes passed, with the engine's check version and the facts a check found ([originals](#originals)) |
| `private/<sha256>.<ext>` | an original, written create-only; read by no origin and no public route |

Records are written create-only or over the token read; nothing is locked and nothing is deleted (file-layer §11). A
receipt is written only after the object was read and hashed whole (never on a content ETag). A storage move does not
copy these records: an upload in flight starts again on the new storage, and receipts are checked again there. An
answer that a file is stored (a whole-file PUT, a completion, a batch with a `present` object) is given only while the
site's settings still name the store it went to and its binding holds (otherwise `503 STORAGE_MOVED`), and while its
`files` setting is the one the request was judged by (otherwise `503 FILES_SETTINGS_CHANGED`). The client asks the batch
check again, which answers by the kinds and limits of that moment.

## Store port (`@foliwake/versioned-repository/store`)

`createMultipart`, `putPart` (streamed, held to size and SHA-256), `completeMultipartCreateOnly`, `abortMultipart`:
all four or none (`hasMultipart`). Memory store, prefixed views and the S3 adapter have them; the filesystem store and
local buckets do not. Conformance: `test/store/multipart-conformance.js` (memory, SeaweedFS 4.48).
