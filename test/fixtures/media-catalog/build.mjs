#!/usr/bin/env node
// Writes the golden vectors of the media catalog contract (docs/contracts/media-catalog.md §10) again:
// `node test/fixtures/media-catalog/build.mjs` (after `node tools/build.mjs`). The inputs are below; the digests
// and the state come from the reference replay (test/catalog/), the bindings digest and the key of a uses record
// from the shared bindings module (src/bindings/). A change of any vector is a change of the contract:
// test/catalog/vectors.test.js fails until the checked-in files and the contract agree.
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { canonicalBytes, digestRecord } from '@foliwake/versioned-repository/canonical';

import { bindingsDigest } from '../../../dist/bindings/records.js';
import { usesKey } from '../../../dist/bindings/store.js';
import { replay } from '../../catalog/reference-replay.js';
import { EPOCH_KEY, GENESIS_KEY, MAX_SEQ, entryKey, readJournal } from '../../catalog/reference-store.js';

const DIR = path.dirname(fileURLToPath(import.meta.url));

const SCOPE = { org: 'default', site: 'example' };
const EPOCH = 'ep_0v3k8m2q7x1c5b9n4d6f';
const NEXT_EPOCH = 'ep_5n8d2f6h9k3m7q1t4v0x';
const IMAGE = 'as_7k2m9x4q1c8v5b3n6d0f';
const AUDIO = 'as_3q9v6c2x8m4k1b7n5d0h';
const UNKNOWN = 'as_9z9z9z9z9z9z9z9z9z9z';
const AUTHOR = 'acct_0123456789abcdef';

const picture = (sha256, bytes) => ({ sha256, ext: 'png', bytes, class: 'private' });
const sound = (sha256, bytes) => ({ sha256, ext: 'mp3', bytes, class: 'media' });
const ALT = 'A driver signals a left turn by arm.';

const opening = (previous, lastSeq, lastEntry) => ({
  op: 'epoch.open',
  previous,
  last_seq: lastSeq,
  last_entry: lastEntry,
});

// One request each: its id, its time and its changes. Entry 6 expects a revision the item no longer has; entry 8
// reuses the id of entry 3 with another payload; entry 9 has two changes, and the second names no item.
const REQUESTS = [
  { id: 'rq_20260105T090000Z_0a1b2c3d4e5f', at: '2026-01-05T09:00:00Z', changes: [opening(null, 0, null)] },
  {
    id: 'rq_20260105T090100Z_1b2c3d4e5f6a',
    at: '2026-01-05T09:01:00Z',
    changes: [
      {
        op: 'item.create',
        item: IMAGE,
        kind: 'image',
        path: 'signals/arm-left',
        title: 'Arm signal — left turn',
        version: picture('a'.repeat(64), 482113),
      },
    ],
  },
  {
    id: 'rq_20260105T100000Z_2c3d4e5f6a7b',
    at: '2026-01-05T10:00:00Z',
    changes: [{ op: 'version.add', item: IMAGE, expect: { rev: 1 }, version: picture('b'.repeat(64), 501220) }],
  },
  {
    id: 'rq_20260105T100500Z_3d4e5f6a7b8c',
    at: '2026-01-05T10:05:00Z',
    changes: [
      {
        op: 'item.edit',
        item: IMAGE,
        expect: { rev: 2 },
        set: { tags: ['signals', 'maneuvers'], fields: { alt: { en: ALT } } },
      },
    ],
  },
  {
    id: 'rq_20260106T080000Z_4e5f6a7b8c9d',
    at: '2026-01-06T08:00:00Z',
    changes: [{ op: 'item.move', item: IMAGE, expect: { rev: 3 }, to: 'maneuvers/driver-left-arm' }],
  },
  {
    id: 'rq_20260106T080100Z_5f6a7b8c9d0e',
    at: '2026-01-06T08:01:00Z',
    changes: [{ op: 'version.add', item: IMAGE, expect: { rev: 3 }, version: picture('c'.repeat(64), 499001) }],
  },
  {
    id: 'rq_20260106T081000Z_6a7b8c9d0e1f',
    at: '2026-01-06T08:10:00Z',
    changes: [
      {
        op: 'item.create',
        item: AUDIO,
        kind: 'audio',
        path: 'signals/arm-left-spoken',
        title: 'Arm signal, spoken',
        version: sound('e'.repeat(64), 73211),
      },
    ],
  },
  {
    id: 'rq_20260105T100000Z_2c3d4e5f6a7b',
    at: '2026-01-05T10:00:00Z',
    changes: [{ op: 'version.add', item: IMAGE, expect: { rev: 4 }, version: picture('d'.repeat(64), 488100) }],
  },
  {
    id: 'rq_20260106T082000Z_7b8c9d0e1f2a',
    at: '2026-01-06T08:20:00Z',
    changes: [
      { op: 'item.edit', item: IMAGE, expect: { rev: 4 }, set: { title: 'Left turn by arm' } },
      { op: 'item.edit', item: UNKNOWN, expect: { rev: 1 }, set: { title: 'Nothing' } },
    ],
  },
];

/** The journal entries of the requests: sequence numbers, `prev` digests and payload digests filled in. */
function entriesOf(requests, { epoch = EPOCH, after = null } = {}) {
  const entries = [];
  for (const { id, at, changes } of requests) {
    const before = entries.at(-1) ?? after;
    entries.push({
      schema: 'catalog-entry/1',
      scope: SCOPE,
      epoch,
      seq: before === null ? 1 : before.seq + 1,
      prev: before === null ? null : digestRecord(before),
      request: { id, at, by: AUTHOR, payload: digestRecord(changes) },
      job: null,
      changes,
    });
  }
  return entries;
}

const vectorOf = (key, record) => ({
  key,
  digest: digestRecord(record),
  bytes: canonicalBytes(record).length,
  record,
});

/**
 * Every write of the root in the life of the store of `epochs.json`, in order: the founding root, the commits of
 * entries 2 to 9, the two root writes of a reopen in place to a second epoch at entry 10 (an administrative state,
 * reserved, then the new epoch active), and the commit of entry 11. Each write adds one to the generation.
 */
const ROOT_WRITES = [
  { write: 'found', tip: 1 },
  ...Array.from({ length: 8 }, (_, n) => ({ write: 'commit', tip: n + 2 })),
  { write: 'reopen: administrative state', tip: 9 },
  { write: 'reopen: new epoch active', tip: 10 },
  { write: 'commit', tip: 11 },
];

/** The generation of the root after `writes`: one per write, the founding root being generation 1. */
function generationAfter(writes) {
  writes.forEach(({ tip }, n) => {
    if (n > 0 && tip < writes[n - 1].tip) throw new Error('a root write moved the tip back');
  });
  return writes.length;
}

const rootOf = (fields) => ({ schema: 'catalog-epoch/2', scope: SCOPE, state: 'active', admin: null, ...fields });

/**
 * The store after a reopen in place: the journal goes on under a new epoch; a late write lands under the old one, and
 * a candidate that no root names yet waits at the next sequence of the new one.
 */
function epochsStore(journal) {
  const last = journal.at(-1);
  const changes = [opening(EPOCH, last.seq, digestRecord(last))];
  const opened = entriesOf([{ id: 'rq_20260107T090000Z_8c9d0e1f2a3b', at: '2026-01-07T09:00:00Z', changes }], {
    epoch: NEXT_EPOCH,
    after: last,
  });
  const next = entriesOf(
    [
      {
        id: 'rq_20260107T091000Z_9d0e1f2a3b4c',
        at: '2026-01-07T09:10:00Z',
        changes: [{ op: 'version.add', item: IMAGE, expect: { rev: 4 }, version: picture('f'.repeat(64), 476530) }],
      },
    ],
    { epoch: NEXT_EPOCH, after: opened[0] },
  );
  const candidate = entriesOf(
    [
      {
        id: 'rq_20260107T092000Z_1f2a3b4c5d6e',
        at: '2026-01-07T09:20:00Z',
        changes: [{ op: 'item.edit', item: IMAGE, expect: { rev: 5 }, set: { title: 'Not committed yet' } }],
      },
    ],
    { epoch: NEXT_EPOCH, after: next[0] },
  );
  const late = entriesOf(
    [
      {
        id: 'rq_20260106T083000Z_0e1f2a3b4c5d',
        at: '2026-01-06T08:30:00Z',
        changes: [{ op: 'item.edit', item: IMAGE, expect: { rev: 4 }, set: { title: 'A late write' } }],
      },
    ],
    { after: last },
  );
  const tip = next[0];
  const root = rootOf({
    epoch: NEXT_EPOCH,
    previous: EPOCH,
    opening: { seq: opened[0].seq, entry: digestRecord(opened[0]) },
    generation: generationAfter(ROOT_WRITES),
    tip: { seq: tip.seq, entry: digestRecord(tip) },
  });
  const genesis = { schema: 'catalog-genesis/1', scope: SCOPE, epoch: EPOCH, opening: digestRecord(journal[0]) };
  return { root, genesis, opened: [...opened, ...next], candidate: candidate[0], late: late[0] };
}

/** Roots at the last sequences: one commit is left after the first, none after the second (contract §2.2). */
function boundaryVectors() {
  const entry = (n) => `sha256:${String(n).repeat(64)}`;
  const atOpening = rootOf({
    epoch: NEXT_EPOCH,
    previous: EPOCH,
    opening: { seq: MAX_SEQ - 1, entry: entry(1) },
    generation: 2,
    tip: { seq: MAX_SEQ - 1, entry: entry(1) },
  });
  const full = { ...atOpening, generation: 3, tip: { seq: MAX_SEQ, entry: entry(2) } };
  return [
    { root: vectorOf(EPOCH_KEY, atOpening), successor: entryKey(NEXT_EPOCH, MAX_SEQ) },
    { root: vectorOf(EPOCH_KEY, full), successor: null },
  ];
}

function epochsVector(journal) {
  const { root, genesis, opened, candidate, late } = epochsStore(journal);
  const objects = [
    vectorOf(EPOCH_KEY, root),
    vectorOf(GENESIS_KEY, genesis),
    ...opened.map((entry) => vectorOf(entryKey(entry.epoch, entry.seq), entry)),
    vectorOf(entryKey(NEXT_EPOCH, candidate.seq), candidate),
    vectorOf(entryKey(EPOCH, late.seq), late),
  ];
  const store = new Map(journal.map((entry) => [entryKey(entry.epoch, entry.seq), entry]));
  for (const { key, record } of objects) store.set(key, record);
  const chain = readJournal(store, SCOPE);
  const state = replay(SCOPE, chain);
  return {
    root_writes: ROOT_WRITES.map(({ write }) => write),
    objects,
    chain: chain.map((entry) => entryKey(entry.epoch, entry.seq)),
    off_chain: [entryKey(NEXT_EPOCH, candidate.seq), entryKey(EPOCH, late.seq)],
    state: { after_seq: state.seq, digest: digestRecord(state) },
    boundaries: boundaryVectors(),
  };
}

/** The uses record and the `metadata.assets` of one page, its bindings digest by the shared module (§7.1). */
function pageBinding(name, versions, uses, extra = {}) {
  const record = { schema: 'asset-uses/1', uses };
  const digest = digestRecord(record);
  const metadata = { assets: { versions, uses: digest }, ...extra.metadata };
  return {
    name,
    metadata,
    ...(extra.media ? { media: extra.media } : {}),
    uses: vectorOf(usesKey('assets', digest), record),
    bindings_digest: bindingsDigest(metadata),
  };
}

const boundVersion = (item) => {
  const { sha256, ext, bytes, class: keyClass } = item.versions[item.current - 1];
  return { key: `${item.id}@${item.current}`, facts: { sha256, ext, kind: item.kind, bytes, class: keyClass } };
};

/** A page that shows the picture twice: by its old path, taking the item's alt text, and by id with its own alt. */
function picturePage(state) {
  const { key, facts } = boundVersion(state.items[IMAGE]);
  const use = (occ, as, took) => ({ occ, as, use: 'image', to: key, took });
  return pageBinding('picture', { [key]: facts }, [
    use('body:image:1', 'asset:signals/arm-left', { alt: state.items[IMAGE].fields.alt.en }),
    use('body:image:2', `asset:~${IMAGE}`, {}),
  ]);
}

/** A page that links the recording: a served data file, so it is in `metadata.files` and `media` too (§7.2). */
function recordingPage(state) {
  const { key, facts } = boundVersion(state.items[AUDIO]);
  const file = { sha256: facts.sha256, ext: facts.ext, kind: 'audio', type: 'audio/mpeg', bytes: facts.bytes };
  const as = 'asset:signals/arm-left-spoken';
  const took = { name: `arm-left-spoken.${facts.ext}` };
  return pageBinding('recording', { [key]: facts }, [{ occ: 'body:file:1', as, use: 'file', to: key, took }], {
    metadata: { files: { [`asset:~${key}`]: file } },
    media: [`media/${facts.sha256}.${facts.ext}`],
  });
}

function vectors() {
  const journal = entriesOf(REQUESTS);
  const state = replay(SCOPE, journal);
  return {
    'journal.json': { entries: journal.map((entry) => vectorOf(entryKey(entry.epoch, entry.seq), entry)) },
    'state.json': { after_seq: state.seq, digest: digestRecord(state), record: state },
    'epochs.json': epochsVector(journal),
    'binding.json': { pages: [picturePage(state), recordingPage(state)] },
  };
}

for (const [name, value] of Object.entries(vectors())) {
  writeFileSync(path.join(DIR, name), `${JSON.stringify(value, null, 2)}\n`);
}
