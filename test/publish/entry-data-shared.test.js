// The uploads of a data file many pages link (src/publish/entry-data.ts) name the provider's one pinned file: no
// page holds the bytes, which are streamed from that file when they are uploaded (src/publish/upload-files.ts).
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { entryDataOf } from '../../dist/publish/entry-data.js';

const FILE = { sha256: 'a'.repeat(64), ext: 'mp3', path: '/pinned/audio/a.mp3', size: 10 };
const provider = { describe: async () => null, stored: () => ({ file: FILE, companions: new Map() }) };
const linking = { data: { 'audio/a.mp3': { kind: 'audio', type: 'audio/mpeg', bytes: 10, companions: [] } } };

test('pages that link one data file stream it from one pinned file; their records are equal', () => {
  const first = entryDataOf(linking, provider, '');
  const second = entryDataOf(linking, provider, '');
  for (const entry of [first, second]) {
    assert.equal(entry.uploads.length, 1);
    assert.equal(entry.uploads[0].bytes, undefined, 'no bytes in memory');
    assert.deepEqual(entry.uploads[0].file, { path: FILE.path, bytes: 10, sha256: FILE.sha256 });
    assert.equal(entry.uploads[0].key, `media/${FILE.sha256}.mp3`);
  }
  assert.deepEqual(first.metadata, second.metadata);
  assert.deepEqual(Object.keys(first.metadata.files), ['audio/a.mp3']);
});
