// The uploads of a data file many pages link (src/publish/entry-data.ts) view the provider's one stored copy:
// no page holds a copy of the bytes, so 500 pages linking one 20 MB MP3 hold 20 MB, not 10 GB.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { entryDataOf } from '../../dist/publish/entry-data.js';

const BYTES = new Uint8Array([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 0]);
const FILE = { sha256: 'a'.repeat(64), ext: 'mp3', bytes: BYTES };
const provider = { describe: async () => null, stored: () => ({ file: FILE, companions: new Map() }) };
const linking = { data: { 'audio/a.mp3': { kind: 'audio', type: 'audio/mpeg', bytes: 10, companions: [] } } };

test('pages that link one data file share its stored bytes; their records are equal', () => {
  const first = entryDataOf(linking, provider, '');
  const second = entryDataOf(linking, provider, '');
  for (const entry of [first, second]) {
    assert.equal(entry.uploads.length, 1);
    assert.equal(entry.uploads[0].bytes.buffer, BYTES.buffer, 'a view of the one stored copy');
    assert.equal(entry.uploads[0].key, `media/${FILE.sha256}.mp3`);
  }
  assert.deepEqual(first.metadata, second.metadata);
  assert.deepEqual(Object.keys(first.metadata.files), ['audio/a.mp3']);
});
