#!/usr/bin/env node
// Writes the golden vectors of the media catalog contract (docs/contracts/media-catalog.md §10) again:
// `node test/fixtures/media-catalog/build.mjs` (after `node tools/build.mjs`). The inputs are below; the digests
// and the state come from the reference replay (test/catalog/reference-replay.js). A change of any vector is a
// change of the contract: test/catalog/vectors.test.js fails until the checked-in files and the contract agree.
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { canonicalJson, digestRecord } from '@foliwake/versioned-repository/canonical';

import { bindingsDigest, replay, snapshotOf } from '../../catalog/reference-replay.js';

const DIR = path.dirname(fileURLToPath(import.meta.url));

const SCOPE = { org: 'default', site: 'example' };
const EPOCH = 'ep_0v3k8m2q7x1c5b9n4d6f';
const ITEM = 'as_7k2m9x4q1c8v5b3n6d0f';
const AUTHOR = 'acct_0123456789abcdef';
const FIRST_BYTES = 'a'.repeat(64);
const SECOND_BYTES = 'b'.repeat(64);
const THIRD_BYTES = 'c'.repeat(64);

const versionOf = (sha256, bytes) => ({ sha256, ext: 'png', bytes, class: 'private' });

// One request each: its id, its time and its changes. The sixth expects a revision the item no longer has.
const REQUESTS = [
  {
    id: 'rq_20260105T090000Z_0a1b2c3d4e5f',
    at: '2026-01-05T09:00:00Z',
    changes: [{ op: 'epoch.open', previous: null }],
  },
  {
    id: 'rq_20260105T090100Z_1b2c3d4e5f6a',
    at: '2026-01-05T09:01:00Z',
    changes: [
      {
        op: 'item.create',
        item: ITEM,
        kind: 'image',
        path: 'signals/arm-left',
        title: 'Arm signal, left turn',
        version: versionOf(FIRST_BYTES, 482113),
      },
    ],
  },
  {
    id: 'rq_20260105T100000Z_2c3d4e5f6a7b',
    at: '2026-01-05T10:00:00Z',
    changes: [{ op: 'version.add', item: ITEM, expect: { rev: 1 }, version: versionOf(SECOND_BYTES, 501220) }],
  },
  {
    id: 'rq_20260105T100500Z_3d4e5f6a7b8c',
    at: '2026-01-05T10:05:00Z',
    changes: [
      {
        op: 'item.edit',
        item: ITEM,
        expect: { rev: 2 },
        set: { tags: ['signals', 'maneuvers'], fields: { alt: { en: 'A driver signals a left turn by arm.' } } },
      },
    ],
  },
  {
    id: 'rq_20260106T080000Z_4e5f6a7b8c9d',
    at: '2026-01-06T08:00:00Z',
    changes: [{ op: 'item.move', item: ITEM, expect: { rev: 3 }, to: 'maneuvers/driver-left-arm' }],
  },
  {
    id: 'rq_20260106T080100Z_5f6a7b8c9d0e',
    at: '2026-01-06T08:01:00Z',
    changes: [{ op: 'version.add', item: ITEM, expect: { rev: 3 }, version: versionOf(THIRD_BYTES, 499001) }],
  },
];

/** The journal entries of the requests: sequence numbers, `prev` digests and payload digests filled in. */
function entriesOf(requests = REQUESTS) {
  const entries = [];
  for (const [index, { id, at, changes }] of requests.entries()) {
    const request = { id, at, by: AUTHOR, payload: digestRecord(changes) };
    const prev = index === 0 ? null : digestRecord(entries[index - 1]);
    entries.push({
      schema: 'catalog-entry/1',
      scope: SCOPE,
      epoch: EPOCH,
      seq: index + 1,
      prev,
      request,
      job: null,
      changes,
    });
  }
  return entries;
}

const sequenceKey = (seq) => String(seq).padStart(12, '0');
const entryKey = (entry) => `catalog/v1/journal/${entry.epoch}/${sequenceKey(entry.seq)}.json`;
const vectorOf = (key, record) => ({ key, digest: digestRecord(record), bytes: canonicalJson(record).length, record });

/** The page binding of a page that shows the item twice, once with the item's own alt text (contract §7). */
function bindingRecord(state) {
  const item = state.items[ITEM];
  const { sha256, ext, bytes } = item.versions[item.current - 1];
  const to = `${ITEM}@${item.current}`;
  return {
    versions: { [to]: { sha256, ext, kind: item.kind, bytes, class: 'private' } },
    uses: [
      { occ: 'body:image:1', as: 'asset:signals/arm-left', use: 'image', to, took: { alt: item.fields.alt.en } },
      { occ: 'body:image:2', as: `asset:~${ITEM}`, use: 'image', to, took: {} },
    ],
  };
}

function vectors() {
  const entries = entriesOf();
  const state = replay(SCOPE, entries);
  const last = entries.at(-1);
  const { manifest, shards } = snapshotOf(state, last);
  const assets = bindingRecord(state);
  return {
    'journal.json': { entries: entries.map((entry) => vectorOf(entryKey(entry), entry)) },
    'state.json': { after_seq: state.seq, digest: digestRecord(state), record: state },
    'snapshot.json': {
      manifest: vectorOf(`catalog/v1/snapshots/${sequenceKey(manifest.seq)}.json`, manifest),
      shards: shards.map((shard, index) => vectorOf(manifest.shards[index].key, shard)),
    },
    'binding.json': { digest: bindingsDigest(assets), record: assets },
  };
}

for (const [name, value] of Object.entries(vectors())) {
  writeFileSync(path.join(DIR, name), `${JSON.stringify(value, null, 2)}\n`);
}
