// The mutable-key rule (packages/versioned-repository/src/foliwake-records/mutable-keys.ts): the keys that
// change in place are exactly those a `putIfMatch` call writes. A new call site fails here until the rule
// and this list know its key.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';

import { branchHostKey, branchLabel, branchRefKey, selectionKey } from '@foliwake/release-formats/branches';
import { NAMED_VERSIONS_KEY, isMutableKey, refKey } from '@foliwake/versioned-repository/foliwake-records';

import { EPOCH_KEY, GENESIS_KEY, entryKey } from '../../dist/catalog/index.js';
import { receiptKey } from '../../dist/files/upload/receipts.js';
import { claimKey, sessionKey } from '../../dist/files/upload/sessions.js';
import { NAMES_KEY } from '../../dist/history/names.js';
import { isMovedKey } from '../../dist/operations/storage-move/records.js';
import { REF_PREFIXES } from '../../dist/operations/storage-move/target-refs.js';
import { PROJECT_ROOT } from '../integration/helpers.js';

const LABEL = branchLabel('feature');
const SHA = 'ab'.repeat(32);
const UPLOAD_ID = `up_${'0f'.repeat(16)}`;
const UPLOADED = { sha256: SHA, format: { ext: '.mp3' } };
const EPOCH = 'ep_0v3k8m2q7x1c5b9n4d6f';

// Each `putIfMatch` call outside the store adapters: its file, the key expression it writes, and a key of
// that form. The store adapters (they implement `putIfMatch`) are not call sites.
const CALL_SITES = [
  ['packages/versioned-repository/src/foliwake-records/ref-write.ts', 'write.key', [refKey('live'), refKey('preview')]],
  ['src/branches/branch-cas.ts', 'key', [branchRefKey(LABEL)]],
  ['src/branches/branch-hosts.ts', 'branchHostKey(name)', [branchHostKey('feature')]],
  ['src/branches/deletion.ts', 'branchRefKey(label)', [branchRefKey(LABEL)]],
  ['src/branches/deletion.ts', 'branchHostKey(name)', [branchHostKey('feature')]],
  ['src/history/names.ts', 'NAMES_KEY', [NAMES_KEY]],
  // Upload sessions and claims are replaced over the token read (sessions.ts updateSession, writeClaim), and a
  // validation receipt gains a second checked format in place (receipts.ts); all through replaceRecord.
  ['src/files/upload/store-json.ts', 'key', [sessionKey(UPLOAD_ID), claimKey(UPLOADED), receiptKey(SHA)]],
  // A storage move copies a ref in place (copyMutable): only objects the rule calls mutable take that path.
  ['src/operations/storage-move/transfer.ts', 'object.key', [refKey('live'), branchRefKey(LABEL), NAMES_KEY]],
  // A cancelled move back puts the old copy's refs back: only the keys refKeysOf lists (mutable ones).
  ['src/operations/storage-move/saved-refs.ts', 'ref.key', [refKey('live'), branchRefKey(LABEL), NAMES_KEY]],
  // The media catalog commits by a conditional write of its root, the one key it replaces (src/catalog/journal).
  ['src/catalog/journal/io.ts', 'key', [EPOCH_KEY]],
];
const ADAPTERS = ['packages/versioned-repository/src/store/', 'src/store/'];

async function sources() {
  const roots = ['src', 'packages'];
  const files = [];
  for (const root of roots) {
    for (const entry of await readdir(path.join(PROJECT_ROOT, root), { recursive: true, withFileTypes: true })) {
      const file = path.relative(PROJECT_ROOT, path.join(entry.parentPath, entry.name));
      if (!entry.isFile() || !file.endsWith('.ts') || file.endsWith('.d.ts')) continue;
      if (file.includes('/dist/') || file.includes('node_modules')) continue;
      if (root === 'packages' && !file.includes('/src/')) continue;
      files.push(file);
    }
  }
  return files;
}

/** Every `putIfMatch(<key>, …)` call outside the adapters: `[file, key expression]`. */
async function callSites() {
  const found = [];
  for (const file of await sources()) {
    if (ADAPTERS.some((dir) => file.startsWith(dir))) continue;
    const text = await readFile(path.join(PROJECT_ROOT, file), 'utf8');
    for (const match of text.matchAll(/\.putIfMatch\(\s*([^,]+),/g)) found.push([file, match[1].trim()]);
  }
  return found;
}

test('every putIfMatch call writes a key the rule calls mutable', async () => {
  const known = CALL_SITES.map(([file, expression]) => `${file} ${expression}`);
  const found = (await callSites()).map(([file, expression]) => `${file} ${expression}`);
  for (const site of found) assert.ok(known.includes(site), `${site}: a key written in place; add it to the rule`);
  for (const site of known) assert.ok(found.includes(site), `${site}: no such call any more; remove it here`);
  for (const [file, expression, keys] of CALL_SITES) {
    for (const key of keys) assert.ok(isMutableKey(key), `${file} ${expression}: ${key}`);
  }
});

test('a storage move lists every key that changes in place, or never copies it', () => {
  for (const key of CALL_SITES.flatMap(([, , keys]) => keys)) {
    const isListed = REF_PREFIXES.some((prefix) => key.startsWith(prefix));
    assert.equal(isListed, isMovedKey(key), key);
  }
  assert.equal(isMovedKey(EPOCH_KEY), false, 'the switch writes the root of the catalog itself');
});

test('the named-versions key is the one the history module writes', () => {
  assert.equal(NAMED_VERSIONS_KEY, NAMES_KEY);
});

test('the catalog root is mutable; its entries and genesis are written once', () => {
  assert.equal(isMutableKey(EPOCH_KEY), true);
  assert.equal(isMutableKey(GENESIS_KEY), false);
  assert.equal(isMutableKey(entryKey(EPOCH, 1)), false);
  assert.equal(isMutableKey(`catalog/v1/journal/${EPOCH}/head.json`), false, 'the head is gone');
});

test('every write-once key is immutable', () => {
  const immutable = [
    'site.json',
    'blobs/sha256/ab',
    'media/ab.png',
    'content-releases/cr.json',
    'code-releases/cd.json',
    'code/cd/app.js',
    'site-releases/sr.json',
    'indexes/sha256/ab',
    'sitemaps/sha256/ab',
    'code-provenance/cd/ab.json',
    'preview/blobs/sha256/ab',
    'preview/refs/live.json',
    selectionKey(LABEL, 'sel_0123456789abcdef0123456789abcdef'),
    `branches/${LABEL}/ref.json/x`,
    'branch-hosts/a/b.json',
    'refs/live.json.bak',
    'history/other.json',
    '_probe/x',
    'uploads/other.json',
    `uploads/claims/${SHA}.json`,
    `file-facts/v2/${SHA}.json`,
  ];
  for (const key of immutable) assert.equal(isMutableKey(key), false, key);
});
