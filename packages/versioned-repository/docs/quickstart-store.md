# Quick start: the object store

This guide uses the **implemented** object-store layer of `@foliwake/versioned-repository`. Every call shown here exists today. For the generic repository API (trees, commits, references), see the G1 target design in the repository's `docs/versioned-repository-quickstart.md`. That design is not implemented yet.

You will:
1. write an object;
2. read it back;
3. reopen a store and find the object still there;
4. see a conditional update conflict and resolve it.

The two runnable examples next to this guide do the same: `examples/store-basics.mjs` and `examples/conditional-update.mjs`.

## The store in four calls

Every backend implements the same `Store` port:

| Call | Does | Ordinary results |
|---|---|---|
| `get(key)` | read an object | `{ status: 'ok', body, token, contentType }` or `{ status: 'missing' }` |
| `putCreateOnly(key, bytes, contentType?)` | write only if the key is absent | `{ status: 'created', token }` or `{ status: 'exists' }` |
| `putIfMatch(key, bytes, token, contentType?)` | replace only if the object still has `token` | `{ status: 'ok', token }`, `{ status: 'precondition_failed' }` or `{ status: 'missing' }` |
| `kind` | the backend name | `'memory'`, `'filesystem'`, `'s3'` |

The default content type is `application/octet-stream` for `putCreateOnly` and `application/json` for `putIfMatch`, in every backend.

These outcomes are values, not errors. Anything else throws a `StoreError` with a `kind`:

| `kind` | Meaning | What to do |
|---|---|---|
| `unavailable` | the request was certainly **not** applied | retry later |
| `ambiguous` | the request **may or may not** have been applied (lost response, failed commit, timeout after sending) | read the key before deciding anything |
| `integrity` | stored bytes are not what they should be | stop; do not overwrite |
| `unsupported` | the backend violated a required capability | use another backend or provider |
| `missing_bucket` | S3 only: the bucket does not exist | create it with `ensureBucket` |

Tokens are opaque strings. Compare them only for equality, pass them back to `putIfMatch`, and never parse them or treat them as content hashes.

**Whether a token can repeat depends on the backend.**

| Backend | Token | After A→B→A (bytes back to an earlier value) |
|---|---|---|
| filesystem | a fresh 128-bit random value on every write | the first token never matches again |
| memory | a per-store counter plus a short digest | the first token never matches again |
| S3-compatible | the provider's ETag, exactly as sent | **the old token can match again**: many providers derive the ETag from the bytes. Local SeaweedFS does, and a stale A token then passes `If-Match` |

So `putIfMatch` alone does not protect against ABA on S3. If a pointer can return to earlier bytes and that matters, put a monotonically increasing generation or a unique operation ID in the pointer's own bytes, so that every write changes them. Foliwake's `refs/live.json` and `refs/preview.json` do this: each carries a generation and an operation ID. The filesystem and memory stores are stricter than S3 here, so passing tests against them proves nothing about S3 ABA behaviour.

## 1. Pick a backend

### In memory

Tests and experiments. Nothing is persisted, and every client in the process shares one object.

```js
import { createMemoryStore } from '@foliwake/versioned-repository/store';

const store = createMemoryStore();
```

### Filesystem (local testing)

One SQLite database in a private directory. It persists across processes and restarts, and several processes of the same user can share one root.

```js
import { createFilesystemStore } from '@foliwake/versioned-repository/store/filesystem';

const store = createFilesystemStore({ root: '/path/to/store' }); // created as 0700 when absent
// … use it …
store.close();
```

The root must be a directory owned by you with mode `0700`. A directory readable by others is refused with a `FilesystemStoreError`, whose `problem` field names the reason. The store is a **local testing backend**: it says nothing about S3 semantics or latency. See "Filesystem store: threat model and limits" in the package README.

### S3-compatible

Any provider that honours `If-None-Match: *` and `If-Match` on `PUT`, for example SeaweedFS, MinIO, Cloudflare R2 or AWS S3. Run `checkStoreCapabilities` once to verify the provider.

```js
import { checkStoreCapabilities } from '@foliwake/versioned-repository/store';
import { createS3Store, ensureBucket } from '@foliwake/versioned-repository/store/s3';

const store = createS3Store({
  endpoint: 'http://127.0.0.1:8333',
  bucket: 'my-test-bucket',
  accessKeyId: process.env.MY_S3_ACCESS_KEY_ID,
  secretAccessKey: process.env.MY_S3_SECRET_ACCESS_KEY,
});
await ensureBucket(store); // creates the bucket if it is absent
const report = await checkStoreCapabilities(store);
if (!report.ok) throw new Error(`provider lacks: ${report.failures.join(', ')}`);
```

Take credentials from the environment or a secret store. Never write them into code or configuration files.

## 2. Write and read

```js
const created = await store.putCreateOnly('notes/hello.txt', Buffer.from('Hello, store!'), 'text/plain; charset=utf-8');
// { status: 'created', token: '"…"' }

await store.putCreateOnly('notes/hello.txt', Buffer.from('again'));
// { status: 'exists' } — create-only never overwrites

const got = await store.get('notes/hello.txt');
// { status: 'ok', body: <Buffer …>, token: created.token, contentType: 'text/plain; charset=utf-8' }
```

Keys are opaque strings, case-sensitive and byte-exact, and never filesystem paths. In the filesystem store, `../escape` is just a key.

## 3. Reopen

```js
store.close();
const reopened = createFilesystemStore({ root: '/path/to/store' });
(await reopened.get('notes/hello.txt')).token === created.token; // true: objects and tokens persist
```

## 4. Conditional update and conflict

A pointer such as `refs/draft.json` is moved with `putIfMatch`. Two writers that read the same token cannot both win.

```js
const seen = await alice.get('refs/draft.json');
const sameSeen = await bob.get('refs/draft.json');

await alice.putIfMatch('refs/draft.json', next('alice'), seen.token);   // { status: 'ok', token }
await bob.putIfMatch('refs/draft.json', next('bob'), sameSeen.token);   // { status: 'precondition_failed' }

// The loser re-reads and decides again with the current token.
const current = await bob.get('refs/draft.json');
await bob.putIfMatch('refs/draft.json', next('bob, after alice'), current.token); // { status: 'ok', token }
```

`putIfMatch` on an absent key returns `missing` and does not create it. The first value is always written with `putCreateOnly`.

## 5. An uncertain write

```js
try {
  await store.putCreateOnly('objects/report.json', bytes, 'application/json');
} catch (error) {
  if (error instanceof StoreError && error.kind === 'ambiguous') {
    const check = await store.get('objects/report.json');
    // ok with your bytes → applied; missing → not applied (safe to retry create-only)
  } else throw error;
}
```

Never retry an ambiguous `putIfMatch` blindly. The first attempt may already have applied, so a retry's outcome tells you nothing on its own. Read first, and decide from the bytes you find.

## Run the examples

From the package directory, or from an installed copy:

```sh
node examples/store-basics.mjs
node examples/conditional-update.mjs
```

Each one creates a fresh temporary root and deletes it at the end.
