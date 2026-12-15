# @foliwake/versioned-repository

Foliwake's storage code as a library: the object-store port and its adapters, canonical hashing, and the existing Foliwake record format.

Private workspace package (not published). Apache-2.0. It was extracted from the engine. Storage formats, keys, IDs and request behaviour are unchanged.

**Start here:** [docs/quickstart-store.md](docs/quickstart-store.md), [docs/tutorial-read-a-foliwake-site.md](docs/tutorial-read-a-foliwake-site.md) and the runnable [examples](examples/).

## Scope

**What it is.** The storage layer Foliwake already runs on, packaged so that it can be:
- tested and used on its own;
- run against a local filesystem backend instead of S3.

**What it is not (yet).**
- The generic repository API (trees, commits, named references) described in the repository's `docs/versioned-repository-quickstart.md`. That is the **G1** target design, a separate later milestone.
- A published npm package.

## Layers

| Layer | Subpath | Contents |
|---|---|---|
| Object store port | `./store` | `Store`, `GetResult`, `StoreToken` and `StoreError`.<br>The memory store and the prefixed store.<br>`putImmutable`: create-only upload with read-back verification.<br>`readBounded`: one object only within a byte ceiling the caller gives per read.<br>Store capability checks (`checkStoreCapabilities`) with their process-level cache.<br>The store metrics collector (`createStoreMetrics`). |
| S3 adapter | `./store/s3` | `createS3Store`, `ensureBucket`, probe-object cleanup. Loads `aws4fetch`. |
| Filesystem adapter | `./store/filesystem` | `createFilesystemStore`, `FilesystemStoreError`. Loads `node:sqlite`. A local testing backend. |
| Foliwake record format | `./foliwake-records` | The record format Foliwake writes:<br>• record shapes and IDs (`cr_`/`cd_`/`sr_`/`op_`);<br>• storage keys (`refs/live.json`, `site-releases/…`, `blobs/sha256/…`);<br>• record builders and digests;<br>• the immutable-record reader (`createRecordReader`, `createOperationRecords`);<br>• the raw reader (`createRawReader`): one GET per call, no cache, records as missing / ok / invalid-json, objects unchanged. |
| Canonical hashing | `./canonical` | Canonical JSON and SHA-256 digests. |
| Instrumentation | `./instrumentation` | Counters, a no-op by default. An application registers its own with `setInstrumentation`. |

There is no root export. Each adapter has its own subpath, so importing `./store` never loads `aws4fetch` or `node:sqlite`.

## Implemented now vs the G1 target

| | Now (R3a) | G1 target design |
|---|---|---|
| Objects | `Store`: `get`, `putCreateOnly`, `putIfMatch` | content-addressed objects |
| Versions | Foliwake's own records (`./foliwake-records`) | generic trees and commits |
| Pointers | `putIfMatch` on a key such as `refs/live.json` | named references with conditional moves |
| Backends | memory, filesystem (local testing), S3-compatible | the same |

## The Foliwake record format

`./foliwake-records` is format-preserving. It writes and reads exactly the bytes, IDs and keys Foliwake has always used, and Foliwake reads them through its own module paths (`src/publish/records.ts` and others), which re-export this package.

- **`trustRecord` does not validate.** It is a type assertion only. It names the record kind of parsed store JSON (`site-ref`, `site-release`, `content-release`, `code-release`) and returns the same value with that type. There is no runtime check. The engine trusts these records because a publisher writes them create-only: they are content-addressed, or reached only through committed refs. A caller that reads records from an untrusted store must validate them itself.
- **`SourceRepository` is Git provenance, not this repository.** It is the verified binding of the source repository a code revision was pinned from:
  - `mode`: remote or local;
  - `identity`.

  It is recorded as `source_repository` in code-provenance records. It has nothing to do with the versioned repository this package stores.

- **Ref writes (`prepareRefWrite`, `restoreRefWrite`, `writeRefOnce`).** A handle fixes the key, the exact body and the precondition of one write of `refs/<channel>.json`: create-only when the ref must not exist yet, `If-Match` on a token otherwise. `writeRefOnce` sends exactly that once and returns `applied`, `conflict` (`exists`, `changed` or `missing`; an update never recreates a ref) or `unknown` (an `ambiguous` or `unavailable` store error). It does no read and no retry. `restoreRefWrite` rebuilds the handle from fields a durable intent already has (`cas_body`, `init`, `channel`, `base.ref_token`).
  - **A restored write is checked first.** `restoreRefWrite` also takes the intent's `operation_id` and `target`, and refuses with a `RefWriteIntegrityError` (nothing sent) when the recorded body is not a `site-ref/1` record of that channel naming that operation, target release and generation. The body's `site` is not compared (a rebase rebuilds the body with the recovering publisher's configured site). Foliwake keeps such an operation `commit_unknown` with its cache obligation and reports `PUBLISH_COMMIT_UNKNOWN` with the diagnostic.
  - **`writeRefOnce` alone is unsafe as a publish operation.** A publication must make its intent durable before the write, and on `unknown` it must prove what happened from the ref and the committed chain before it sends anything again (Foliwake's `commitLoop` and `resolveUnknown` in `src/publish/index.ts`). Resending after `unknown` without that proof can apply a stale write over a newer one.

## Capability gaps

The `Store` port is deliberately small.

- **Missing operations.** It has no listing, no deletion (apart from the S3 adapter's probe-object cleanup), no range reads and no streaming. Objects are read and written whole, in memory.
- **Bounded reads.** `readBounded(store, key, maxBytes, { signal })` answers the bytes, `missing`, or `too_large` with the object's size, and never materializes an object over the ceiling. The filesystem store bounds it in SQL: an inline row's BLOB is selected only within the ceiling, a streamed object's recorded size is checked before any chunk is read, and each chunk is selected only at the length that size gives it. The memory store checks the held buffer's length before copying it. Every other store is read through `getStream`, as a range of at most the ceiling, with its declared size checked before the body is read and the bytes counted as they arrive: more or fewer than declared is `StoreError('integrity')`. The S3 adapter reads at most 16 KiB of an error answer's body (a 404 cut short is not a missing key). An aborted `signal` ends the read, its body included (`StoreError('unavailable')`, the stream cancelled; on S3 the request itself, its retries and an error body too). No cancellation is waited for. A 200 whose `Content-Range` names only a part is refused. A store with neither cannot bound a read (`StoreError('unsupported')`). A wrapper around a store must pass `readBounded` on, as the prefixed store does.
- **No garbage collection.** Nothing removes objects that no reference reaches any more.
- **Providers.** Not every S3 provider honours conditional writes. `checkStoreCapabilities` verifies create-only, If-Match, the missing-pointer case and read-after-write (C1–C5) before a provider is used.
- **The filesystem store is local and synchronous.** It uses `node:sqlite` from the calling thread, so a write that waits for another process's lock blocks the event loop until the busy timeout (default 5 s). It suits tests, demos and single-host tools, not a server under load. Objects are limited by SQLite's maximum blob size (1 GB by default) and by memory.

## Safety notes

- **Ambiguous writes.** A `StoreError('ambiguous')` means the write may have been applied. Resolve it with a read before anything else; never retry a `putIfMatch` blindly.
- **Tokens and ABA.** Tokens are opaque: compare them only for equality.
  - The filesystem and memory stores issue a token that never matches again once the object changes, even if the bytes return to an earlier value (A→B→A).
  - **The S3 adapter forwards the provider's ETag unchanged.** Many providers derive it from the bytes, local SeaweedFS among them, so after A→B→A the first token can pass `If-Match` again.
  - Where ABA matters, keep a monotonically increasing generation or a unique operation ID in the pointer's own bytes, as Foliwake's refs do. Tests against the local backends do not show S3 ABA behaviour; the repository's SeaweedFS conformance test (C8, ABA) shows the S3 case.
- **Credentials.** Take S3 credentials from the environment or a secret store. The package never logs keys, URLs, headers or bodies in its counters.
- **One module instance.** Foliwake's old paths (`src/store/*`, `src/shared/canonical.ts`, `src/publish/records.ts`) are pure re-exports. A process therefore has exactly one `StoreError` class and one capability cache. Do not bundle a second copy of the package into an application.

## Filesystem store: threat model and limits

The filesystem store keeps one SQLite database, `foliwake-store.sqlite`, in its root directory. It uses WAL with `synchronous=FULL`.

**What it guards against.** Accidental misuse and other OS users. It does **not** defend against a malicious process running as the same user: such a process can always change your files.

**Checks on every open:**
- **The root.**
  - It is resolved with `realpath`. Aliases such as macOS `/tmp` → `/private/tmp` are canonical, so a symlink to a store opens that store.
  - It must be a directory owned by you with no group or other permission bits (`0700`). A traversable `0755` root is refused, because other users could reach the files inside.
- **The database and each SQLite sidecar** (`-wal`, `-shm`, `-journal`) present must:
  - be a regular file (no symlinks);
  - be owned by you;
  - have exactly one link (a sidecar SQLite removes during the check, which macOS can show with no link left, counts as absent);
  - have mode `0600`.

  A loose file such as `0644` or `0666` is refused and never "repaired".
- **A new database** is created by the store itself, exclusively and without following symlinks, with mode `0600`, before SQLite opens it. SQLite gives its sidecars the same mode.
- **Identity.**
  - The database must keep its device and inode across the open.
  - It records its own resolved root, and that must match. A database linked, copied or moved from another root is refused, so writes meant for one store never land in another. Moving a store is not supported.
- **Files that are not stores.** These are refused:
  - a non-SQLite file;
  - an SQLite database with another schema;
  - an SQLite database with the same table names but another definition, such as `COLLATE NOCASE` keys, a missing primary key, a non-`STRICT` table, or an extra index or trigger.

  All these checks only read. A refused database keeps its exact bytes and journal mode, and only a new or verified store is switched to WAL.
- **ACLs are not inspected.** A root carrying ACL entries is unsupported.

**Concurrency.**
- Every conditional write is one `BEGIN IMMEDIATE` transaction: read the row, decide, write the row with a fresh 128-bit random token.
- Processes racing on one key get exactly one winner.
- Opening an existing store only reads, so it never waits for another process's writes.
- Two processes opening the same empty root both succeed, and exactly one creates the schema.

**Failures.**
- An error before `COMMIT`, or a lock still held beyond the busy timeout, is `unavailable`: not applied.
- Any error at or after `COMMIT` is `ambiguous`, and the caller resolves it with a read.
- The connection stays usable after either.

**Durability.**
- **A killed process loses no committed write and leaves no partial one.** A killed initialisation leaves an empty database, which the next open initialises. Both are tested.
- **Power loss** is covered only to the extent of SQLite with `synchronous=FULL` on a local APFS or ext4 volume, and is not tested.

## Supported platforms

- **Node.js `>=22.22`**, the range Foliwake is tested on. `node:sqlite` is required for the filesystem store; on Node 22 it prints an experimental-feature warning.
- **macOS (APFS)** is tested natively. **Linux** is tested only in a container whose temporary directory is a host bind mount, so a native ext4 volume has not been tested yet.
- **Windows is not supported** for the filesystem store: its checks rely on POSIX owner and mode bits.
- **Network filesystems (NFS, SMB) and shared volumes are not supported** for the filesystem store.
