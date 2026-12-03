# Versioned repository: proposed quick start (G1 target design)

> **Status: target design (G1), not implemented.** The generic API on this page (`openRepository`, trees, commits, references) is a later milestone.
>
> What exists today is the extracted storage layer in `packages/versioned-repository`: the object store (memory, filesystem, S3-compatible), canonical hashing and Foliwake's existing record format. Its runnable guide is [`packages/versioned-repository/docs/quickstart-store.md`](../packages/versioned-repository/docs/quickstart-store.md), and its overview is [`packages/versioned-repository/README.md`](../packages/versioned-repository/README.md).

This walkthrough shows how the proposed standalone library would feel to use. **It is a design example, not runnable code yet.** R3a first extracts Foliwake’s existing storage implementation; the generic API shown here is a later milestone.

Package imports, `openRepository`, `s3Store`, and the branded-ID validation helpers below are illustrative entry points whose exact signatures still need defining. `pendingOperations` is application-owned durable storage, not a library service.

## What you are building

A documentation repository with two files:

```text
index.md
guides/install.md
```

You will save a version, select it as `draft`, change one file, and browse earlier versions.

The library has four concepts:

| Concept | What it holds |
|---|---|
| Object | Immutable file bytes, identified by their hash. |
| Tree | A complete mapping of file paths to objects, content types and metadata. |
| Commit | A version: tree, parent version, operation ID, preparation time and metadata. |
| Reference | A name such as `draft` or `published` pointing to a commit. |

Creating a commit does not select it or publish anything. Updating a reference is a separate, conditional operation.

## 1. Open a repository

```ts
const repo = openRepository({
  store: s3Store,
  namespace: parseNamespaceId('product-docs'),
});

const draftRef = parseRefName('draft');
const homePath = parseRepoPath('index.md');
const installPath = parseRepoPath('guides/install.md');
const utf8Bytes = (text: string) => new TextEncoder().encode(text);
```

These helpers validate input and return strings with distinct TypeScript types:

| Call | Runtime value | TypeScript type |
|---|---|---|
| `parseNamespaceId('product-docs')` | `'product-docs'` | `NamespaceId` |
| `parseRefName('draft')` | `'draft'` | `RefName` |
| `parseRepoPath('index.md')` | `'index.md'` | `RepoPath` |
| `parseRepoPath('guides/install.md')` | `'guides/install.md'` | `RepoPath` |

Invalid input throws a validation error. Paths are normalized to NFC as defined in the contract. These calls do not create files, references or S3 records. Later examples use `parseOperationId` in the same way to validate an operation identity.

`utf8Bytes(text)` returns a `Uint8Array` containing UTF-8 bytes. It is a local convenience function, not a repository operation.

The namespace separates this repository’s records. Your application supplies storage credentials and access policy. The library handles storage keys.

Paths are relative and case-sensitive. References can have names such as `draft`, `published`, or `experiments/new-layout`; they are not restricted to Foliwake’s live and preview channels.

### Run locally without S3

The filesystem backend itself is implemented: `createFilesystemStore({ root })` from `@foliwake/versioned-repository/store/filesystem`. It needs a private (`0700`) root, so use a fresh directory from `mkdtemp`, not a shared `/tmp` path. The repository API around it is still the G1 design. The proposed usage is:

```ts
const repo = openRepository({
  store: filesystemStore('/tmp/product-docs-example'),
  namespace: parseNamespaceId('product-docs'),
});
```

The remaining repository calls stay the same. Reopen the same directory to read previously saved data; use a fresh temporary directory for an isolated test. No S3 credentials or Docker service are needed.

This is planned, not implemented. The filesystem adapter will first support the extracted store port; the generic repository API in this tutorial still arrives later. It must preserve conditional writes and work across local processes. Initial support targets local macOS/Linux filesystems, not network-mounted directories. It complements rather than replaces tests against real S3-compatible storage.

## 2. Store the files

```ts
const home = await repo.putObject(
  utf8Bytes('# Welcome\nOur product documentation.\n'),
);

const install = await repo.putObject(
  utf8Bytes('# Installation\nRun the installer.\n'),
);
```

These calls return content-derived object IDs. Identical bytes produce the same identity. Existing objects are immutable: changing a file creates a different object.

## 3. Assemble a snapshot

```ts
const tree = await repo.putTree([
  {
    path: homePath,
    object: home,
    contentType: 'text/markdown',
    metadata: null,
  },
  {
    path: installPath,
    object: install,
    contentType: 'text/markdown',
    metadata: null,
  },
]);
```

A tree is the complete file listing for a version. Unchanged files can appear in many trees using the same object IDs. Content type belongs to the path entry, rather than to the stored bytes.

## 4. Create the first version

```ts
const operation = parseOperationId(crypto.randomUUID());

const prepared = repo.prepareCommit({
  parent: null,
  tree,
  operation,
  createdAt: new Date().toISOString(),
  metadata: { message: 'Initial documentation' },
});

// Persist the operation and prepared bytes if this workflow must survive restart.
await pendingOperations.saveCommit(operation, prepared.serialize());
const version = await repo.putCommit(prepared);
```

The commit now exists, but `draft` does not point to it yet. Its timestamp is when it was prepared, not proof of when a website became live.

## 5. Select the version as draft

```ts
const change = await repo.prepareRefUpdate({
  name: draftRef,
  target: version,
  operation,
  expected: { kind: 'absent' },
  committedAt: new Date().toISOString(),
});

// Save the exact request before sending it.
await pendingOperations.saveRefUpdate(operation, change.serialize());

const outcome = await repo.applyRefUpdateOnce(change);
```

Handle all three outcomes:

| Outcome | What your application does |
|---|---|
| `applied` | Records success and uses `outcome.observed` as the new reference observation. |
| `conflict` | Reads the current reference and decides whether to reconcile or reject the change. |
| `unknown` | Keeps the durable request and reconciles its outcome before claiming success or attempting a different update. |

`unknown` means storage might have accepted the write but its response was lost. The library does not retry a reference write behind your back.

`pendingOperations` could be backed by your application’s database. If selecting a version also requires work such as CDN invalidation, record that obligation durably before moving the reference.

## 6. Read a file

After a successful update:

```ts
const draft = await repo.readRef(draftRef);
if (!draft) throw new Error('Draft does not exist');

const file = await repo.readFile(draft.commit, installPath);
if (file) console.log(file.bytes.toString('utf8'));
```

`readFile` returns `null` when the path is absent from an intact version. Missing or corrupt storage records are errors, not “file not found”.

Read the reference once and retain its commit ID when you need a consistent view of several files. Later reference updates cannot change that commit’s contents.

## 7. Change one file

Start from the reference you actually observed:

```ts
const draft = await repo.readRef(draftRef);
if (!draft) throw new Error('Draft does not exist');

const previous = await repo.readCommit(draft.commit);
const entries = await repo.readTree(previous.tree);

const updatedInstall = await repo.putObject(
  utf8Bytes('# Installation\nRun the new installer.\n'),
);

const nextTree = await repo.putTree(
  entries.map(entry =>
    entry.path === installPath
      ? { ...entry, object: updatedInstall }
      : entry,
  ),
);

const operation = parseOperationId(crypto.randomUUID());
const prepared = repo.prepareCommit({
  parent: draft.commit,
  tree: nextTree,
  operation,
  createdAt: new Date().toISOString(),
  metadata: { message: 'Update installation instructions' },
});

await pendingOperations.saveCommit(operation, prepared.serialize());
const nextVersion = await repo.putCommit(prepared);

const change = await repo.prepareRefUpdate({
  name: draftRef,
  target: nextVersion,
  operation,
  expected: { kind: 'observed', value: draft },
  committedAt: new Date().toISOString(),
});

await pendingOperations.saveRefUpdate(operation, change.serialize());
const outcome = await repo.applyRefUpdateOnce(change);
// Handle applied, conflict and unknown as in step 5.
```

Only the installation file needs a new content object. The homepage retains its existing object ID. New tree and commit records describe the new version.

If someone advances `draft` after you read it, your conditional update conflicts. The library does not silently overwrite their work or merge files. Your application decides how to resolve the competing changes.

To add a file, add an entry to the next tree. To remove a file, omit its entry. Earlier versions still contain their original files.

## 8. Browse history

```ts
const firstPage = await repo.history(draftRef, { limit: 20 });

for (const entry of firstPage.entries) {
  console.log(entry.id, entry.commit.metadata);
}

if (firstPage.incomplete) {
  // Tell the user that older history could not be fully read.
}

if (firstPage.next) {
  const nextPage = await repo.history(draftRef, {
    limit: 20,
    cursor: firstPage.next,
  });
}
```

Pagination is anchored to the initially observed head. New updates do not shuffle that sequence. Cursor verification may traverse older commits; this first design does not promise constant-time access to deep history.

To browse a historical version, use its commit ID:

```ts
const oldFile = await repo.readFile(oldVersionId, installPath);
```

A historical website viewer would keep that version ID while resolving every page and asset. HTTP routing and authorisation belong to the application.

## 9. Restore an earlier version

Restoration creates a new commit using an old tree:

```ts
const current = await repo.readRef(draftRef);
if (!current) throw new Error('Draft does not exist');

const old = await repo.readCommit(oldVersionId);
const operation = parseOperationId(crypto.randomUUID());

const restoration = repo.prepareCommit({
  parent: current.commit,
  tree: old.tree,
  operation,
  createdAt: new Date().toISOString(),
  metadata: { message: 'Restore the earlier documentation' },
});
```

Persist and write this commit, then conditionally update `draft` using `current`, exactly as in step 7. The old bytes are reused, and history records the restoration. Existing references cannot simply be reset backwards.

## 10. Create another named reference

A new reference can start at an existing version:

```ts
const operation = parseOperationId(crypto.randomUUID());
const branch = await repo.prepareRefUpdate({
  name: parseRefName('experiments/new-layout'),
  target: currentVersionId,
  operation,
  expected: { kind: 'absent' },
  committedAt: new Date().toISOString(),
});

await pendingOperations.saveRefUpdate(operation, branch.serialize());
const outcome = await repo.applyRefUpdateOnce(branch);
```

No files need copying. This reference shares the existing commit and its ancestors, then can advance independently.

Its inherited ancestors do not mean those versions were previously selected under this new name. A reference’s own action timeline is separate from commit ancestry.

## Recovery after an uncertain write

On restart, restore the saved request rather than generating a new timestamp or precondition:

```ts
const saved = await pendingOperations.loadRefUpdate(operation);
const mutation = repo.restoreRefUpdate(saved);
```

Your recovery logic must establish what happened before resending it:

- An exact current reference action match or a durable success receipt can prove success.
- For an append, commit ancestry can provide proof under the operation-identity rules in the contract.
- For a new reference pointing to an existing commit, finding that commit in history does not prove your request created the reference. Another writer could have selected the same commit.
- Resend the identical request only when the original precondition still holds. Do not replace its precondition with a newer observation as a retry.
- If evidence is unavailable or insufficient, keep the outcome unknown. Some lost bootstrap outcomes remain indeterminate without an additional action log.

The library supplies conditional writes and evidence. Your application owns operation identity, deduplication and durable recovery policy.

## Where Foliwake fits

| Library | Foliwake application |
|---|---|
| Store immutable bytes and versions | Read Drupal, Google Docs and Git |
| Read files at an exact version | Convert content and render HTML |
| Conditionally advance named references | Decide which reviewed pages may be published |
| Check integrity and ancestry | Check source freshness and frontend compatibility |
| Return conflicts and uncertain outcomes | Reconcile operations and refresh the CDN |

The library does not discover dependencies hidden inside HTML, enforce editorial permissions, or run publication workflows. A consumer must include all files and metadata needed to reproduce its version.

The initial design has no garbage collection or reference deletion. Failed preparation can leave unreferenced immutable records. Retention and cleanup require a separate design that protects historical versions and operations still recovering.

## What arrives first

R3a packages the existing storage and record handling with compatibility tests. Subsequent extraction stages integrate real Foliwake readers and writers while preserving existing buckets. The generic backend described in this tutorial is a separate milestone; the Foliwake record adapter must not pretend to implement methods it does not support.
