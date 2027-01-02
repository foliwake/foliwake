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
import { schemaOf } from '../../catalog/reference-entry.js';
import { replay } from '../../catalog/reference-replay.js';
import { EPOCH_KEY, GENESIS_KEY, MAX_SEQ, entryKey, readJournal } from '../../catalog/reference-store.js';

const DIR = path.dirname(fileURLToPath(import.meta.url));

const SCOPE = { org: 'default', site: 'example' };
const EPOCH = 'ep_0v3k8m2q7x1c5b9n4d6f';
const NEXT_EPOCH = 'ep_5n8d2f6h9k3m7q1t4v0x';
const IMAGE = 'as_7k2m9x4q1c8v5b3n6d0f';
const AUDIO = 'as_3q9v6c2x8m4k1b7n5d0h';
const MANUAL = 'as_1d5h9m3r7w0b4f8k2p6t';
const FILM = 'as_4t8w2c6j0n5r9x3g7k1m';
const SIGN = 'as_6b1f5k9p3s7v2y4z8c0d';
const UNKNOWN = 'as_9z9z9z9z9z9z9z9z9z9z';
const AUTHOR = 'acct_0123456789abcdef';

const picture = (sha256, bytes) => ({ sha256, ext: 'png', bytes, class: 'private' });
const download = (sha256, bytes, original) => ({ sha256, ext: 'fwdl', bytes, class: 'media', original });
const sound = (sha256, bytes) => ({ sha256, ext: 'mp3', bytes, class: 'media' });
const film = (sha256, bytes) => ({ sha256, ext: 'mp4', bytes, class: 'media' });
const drawing = (sha256, bytes) => ({ sha256, ext: 'svg', bytes, class: 'private' });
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
      schema: schemaOf(changes),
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

/** One request after the golden journal: minute `n` of the next hour, and its changes. */
const afterwards = (n, ...changes) => ({
  id: `rq_20260106T09${String(n).padStart(2, '0')}00Z_${String(n).repeat(12).slice(0, 12)}`,
  at: `2026-01-06T09:${String(n).padStart(2, '0')}:00Z`,
  changes,
});
const onItem = (op, item, rev, rest = {}) => ({ op, item, expect: { rev }, ...rest });

/** What each request does is in its `case`, with the result replay gives it. */
const MIXED = [
  ['a trash', onItem('item.trash', IMAGE, 4)],
  ['an edit of an item in the trash', onItem('item.edit', IMAGE, 5, { set: { title: 'Unseen' } })],
  ['a version for it', onItem('version.add', IMAGE, 5, { version: picture('9'.repeat(64), 1) })],
  ['a move of it, onto a name that is taken too', onItem('item.move', IMAGE, 5, { to: 'signals/arm-left-spoken' })],
  ['a stale trash of it', onItem('item.trash', IMAGE, 4)],
  ['a second trash', onItem('item.trash', IMAGE, 5)],
  [
    'a new item at its alias',
    {
      op: 'item.create',
      item: MANUAL,
      kind: 'image',
      path: 'signals/arm-left',
      title: 'Another',
      version: picture('8'.repeat(64), 2),
    },
  ],
  ['a restore', onItem('item.restore', IMAGE, 5)],
  ['a second restore', onItem('item.restore', IMAGE, 6)],
  [
    'a file of any format',
    {
      op: 'item.create',
      item: MANUAL,
      kind: 'file',
      path: 'manuals/engine',
      title: 'Engine manual',
      version: download('1'.repeat(64), 5_000_000_000, 'pdf'),
    },
  ],
  ['another file for it', onItem('version.add', MANUAL, 1, { version: download('2'.repeat(64), 4096, 'bin') })],
  ['a picture for a file', onItem('version.add', MANUAL, 2, { version: picture('3'.repeat(64), 3) })],
  ['a file for a picture', onItem('version.add', IMAGE, 6, { version: download('4'.repeat(64), 4, 'png') })],
  ['the recording goes to the trash', onItem('item.trash', AUDIO, 1)],
];

/** Changes no reader takes in an entry of this schema: each stops a replay after the golden journal. */
const STOPS = [
  ['a trash in /1', 'catalog-entry/1', onItem('item.trash', IMAGE, 4)],
  ['a restore in /1', 'catalog-entry/1', onItem('item.restore', IMAGE, 4)],
  [
    'a file in /1, five fields',
    'catalog-entry/1',
    onItem('version.add', IMAGE, 4, { version: download('5'.repeat(64), 5, 'pdf') }),
  ],
  [
    'a file in /1, four fields',
    'catalog-entry/1',
    onItem('version.add', IMAGE, 4, { version: { ...picture('5'.repeat(64), 5), ext: 'fwdl', class: 'media' } }),
  ],
  [
    'a file without its original extension',
    'catalog-entry/2',
    onItem('version.add', IMAGE, 4, { version: { ...picture('5'.repeat(64), 5), ext: 'fwdl', class: 'media' } }),
  ],
  [
    'an original extension in capitals',
    'catalog-entry/2',
    onItem('version.add', IMAGE, 4, { version: download('5'.repeat(64), 5, 'PDF') }),
  ],
  [
    'a private file',
    'catalog-entry/2',
    onItem('version.add', IMAGE, 4, { version: { ...download('5'.repeat(64), 5, 'pdf'), class: 'private' } }),
  ],
  [
    'a picture with an original extension',
    'catalog-entry/2',
    onItem('version.add', IMAGE, 4, { version: { ...picture('5'.repeat(64), 5), original: 'png' } }),
  ],
  ['a trash without the revision seen', 'catalog-entry/2', { op: 'item.trash', item: IMAGE }],
  ['a purge, which is reserved', 'catalog-entry/2', onItem('item.purge', IMAGE, 4)],
  ['a schema of later', 'catalog-entry/5', onItem('item.trash', IMAGE, 4)],
];

const filmAt = (at, version = film('6'.repeat(64), 104_857_600)) => ({
  op: 'item.create',
  item: FILM,
  kind: 'video',
  path: at,
  title: 'The turn',
  version,
});

/** Requests after the mixed chain, about a video; only those that bring a version of one need the third schema. */
const VIDEO = [
  ['a video at the name of a file', filmAt('manuals/engine')],
  ['a video', filmAt('maneuvers/turn')],
  ['an edit of it', onItem('item.edit', FILM, 1, { set: { tags: ['maneuvers'] } })],
  ['a move of it', onItem('item.move', FILM, 2, { to: 'maneuvers/left-turn' })],
  ['another version of it', onItem('version.add', FILM, 3, { version: film('7'.repeat(64), 9_300) })],
  ['a trash of it', onItem('item.trash', FILM, 4)],
  ['a version for it in the trash', onItem('version.add', FILM, 5, { version: film('8'.repeat(64), 1) })],
  ['a restore of it', onItem('item.restore', FILM, 5)],
  ['a file that was an mp4', onItem('version.add', MANUAL, 2, { version: download('7'.repeat(64), 9_300, 'mp4') })],
  ['a video for that file', onItem('version.add', MANUAL, 3, { version: film('7'.repeat(64), 9_300) })],
  ['a file for the video', onItem('version.add', FILM, 6, { version: download('7'.repeat(64), 9_300, 'mp4') })],
  [
    'a picture, a trash and a video in one entry',
    onItem('version.add', IMAGE, 6, { version: picture('9'.repeat(64), 7) }),
    onItem('item.trash', MANUAL, 3),
    onItem('version.add', FILM, 6, { version: film('9'.repeat(64), 7) }),
  ],
];

/** Changes no reader takes in an entry of this schema, after the mixed chain. */
const VIDEO_STOPS = [
  ['a video in /1', 'catalog-entry/1', filmAt('maneuvers/turn')],
  ['a video in /2', 'catalog-entry/2', filmAt('maneuvers/turn')],
  [
    'a version of a video in /2',
    'catalog-entry/2',
    onItem('version.add', IMAGE, 6, { version: film('7'.repeat(64), 7) }),
  ],
  ['a private video', 'catalog-entry/3', filmAt('maneuvers/turn', { ...film('7'.repeat(64), 7), class: 'private' })],
  [
    'a video with an original extension',
    'catalog-entry/3',
    filmAt('maneuvers/turn', { ...film('7'.repeat(64), 7), original: 'mp4' }),
  ],
  ['a video that is a recording', 'catalog-entry/3', filmAt('maneuvers/turn', sound('7'.repeat(64), 7))],
  ['a file stored as a video', 'catalog-entry/3', { ...filmAt('maneuvers/turn'), kind: 'file' }],
];

const signAt = (at, version = drawing('a'.repeat(64), 2_048)) => ({
  op: 'item.create',
  item: SIGN,
  kind: 'image',
  path: at,
  title: 'Stop',
  version,
});

/** Requests after the chain of the videos, about a picture that is an SVG. */
const SVG = [
  ['an SVG at the name of a file', signAt('manuals/engine')],
  ['an SVG', signAt('signs/stop')],
  ['an edit of it', onItem('item.edit', SIGN, 1, { set: { fields: { alt: { en: 'Stop' } } } })],
  ['a picture of pixels for it', onItem('version.add', SIGN, 2, { version: picture('b'.repeat(64), 900) })],
  ['an SVG for a picture of pixels', onItem('version.add', IMAGE, 7, { version: drawing('c'.repeat(64), 901) })],
  ['a trash of it', onItem('item.trash', SIGN, 3)],
  ['a restore of it', onItem('item.restore', SIGN, 4)],
  ['a download that is an SVG', onItem('version.add', SIGN, 5, { version: download('a'.repeat(64), 2_048, 'svg') })],
  ['an SVG for a video', onItem('version.add', FILM, 7, { version: drawing('d'.repeat(64), 902) })],
];

/** Changes no reader takes in an entry of this schema, after the chain of the videos. */
const SVG_STOPS = [
  ['an SVG in /1', 'catalog-entry/1', signAt('signs/stop')],
  ['an SVG in /2', 'catalog-entry/2', signAt('signs/stop')],
  ['an SVG in /3', 'catalog-entry/3', signAt('signs/stop')],
  [
    'an SVG that origins could send',
    'catalog-entry/4',
    signAt('signs/stop', { ...drawing('e'.repeat(64), 1), class: 'media' }),
  ],
  ['an SVG of the kind file', 'catalog-entry/4', { ...signAt('signs/stop'), kind: 'file' }],
];

const keyed = (entry) => vectorOf(entryKey(entry.epoch, entry.seq), entry);

/** The entry of a change under another schema than a writer would give it. */
function stopAfter(last, [name, schema, change]) {
  const [entry] = entriesOf([afterwards(1, change)], { after: last });
  return { case: name, ...keyed({ ...entry, schema }) };
}

/** The entries that make the requests of `cases` after `before`, each with the result replay gives it. */
function chainVector(before, cases, firstMinute) {
  const added = entriesOf(
    cases.map(([, ...changes], n) => afterwards(firstMinute + n, ...changes)),
    { after: before.at(-1) },
  );
  const state = replay(SCOPE, [...before, ...added]);
  const entries = added.map((entry, n) => {
    const { result, reason = null } = state.requests[entry.request.id];
    return { case: cases[n][0], result, reason, ...keyed(entry) };
  });
  return { added, entries, state: { after_seq: state.seq, digest: digestRecord(state), items: state.items } };
}

/** Entries of the first three schemas after the mixed chain, with that chain before them. */
function videoChain(journal) {
  const before = [...journal, ...chainVector(journal, MIXED, 1).added];
  return { before, ...chainVector(before, VIDEO, MIXED.length + 1) };
}

function videoVector(journal) {
  const { before, entries, state } = videoChain(journal);
  return { entries, state, stops: VIDEO_STOPS.map((stop) => stopAfter(before.at(-1), stop)) };
}

/** Entries of all four schemas after the chain of the videos. */
function svgVector(journal) {
  const video = videoChain(journal);
  const before = [...video.before, ...video.added];
  const { entries, state } = chainVector(before, SVG, MIXED.length + VIDEO.length + 1);
  return { entries, state, stops: SVG_STOPS.map((stop) => stopAfter(before.at(-1), stop)) };
}

/**
 * The golden journal with entries of both schemas after it; and beside it a candidate of `/1` that a writer left after
 * a tip of `/2`, with the state once the next writer adopted it.
 */
function mixedVector(journal) {
  const { added, entries, state } = chainVector(journal, MIXED, 1);
  const [pending] = entriesOf([afterwards(30, onItem('item.edit', IMAGE, 6, { set: { title: 'Adopted' } }))], {
    after: added.at(-1),
  });
  const adopted = replay(SCOPE, [...journal, ...added, pending]);
  return {
    entries,
    state,
    pending: { ...keyed(pending), state: { after_seq: adopted.seq, digest: digestRecord(adopted) } },
    stops: STOPS.map((stop) => stopAfter(journal.at(-1), stop)),
  };
}

function vectors() {
  const journal = entriesOf(REQUESTS);
  const state = replay(SCOPE, journal);
  return {
    'journal.json': { entries: journal.map((entry) => vectorOf(entryKey(entry.epoch, entry.seq), entry)) },
    'state.json': { after_seq: state.seq, digest: digestRecord(state), record: state },
    'epochs.json': epochsVector(journal),
    'mixed.json': mixedVector(journal),
    'video.json': videoVector(journal),
    'svg.json': svgVector(journal),
    'binding.json': { pages: [picturePage(state), recordingPage(state)] },
  };
}

for (const [name, value] of Object.entries(vectors())) {
  writeFileSync(path.join(DIR, name), `${JSON.stringify(value, null, 2)}\n`);
}
