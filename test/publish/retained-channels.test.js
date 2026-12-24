// The retained channels of a site (src/publish/retained-channels.ts). Equivalence: retainedBindingRoots, now built
// on the shared enumeration, gives the same roots or the same error as the scan it replaced (test/helpers/
// retention-oracle.js), and reads the same keys in the same order, on every case below. Then the enumeration's own
// facts, and the `report` policy, which reports a record it cannot read and goes on.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { putRecordAt } from '@foliwake/versioned-repository/foliwake-records';

import { retainedBindingRoots } from '../../dist/publish/binding-retention.js';
import { retainedChannels } from '../../dist/publish/retained-channels.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { oracleBindingRoots } from '../helpers/retention-oracle.js';

/** Valid IDs named by one letter (its character code in hex, repeated). */
const hexOf = (c) => c.charCodeAt(0).toString(16);
const SR = (c) => `sr_${hexOf(c).repeat(16)}`;
const CR = (c) => `cr_${hexOf(c).repeat(32)}`;
const USES = (c) => `sha256:${c.repeat(64)}`;
const VERSION = `cv_${'9'.repeat(64)}`;

const bound = (id, uses, versions = {}) => ({ page_id: id, metadata: { entities: { versions, uses } } });
const plain = (id) => ({ page_id: id, metadata: {} });
const release = (parent, content) => ({ schema: 'site-release/1', site: 's', content_release: content, parent });
const evidence = (sr) => ({ schema: 'binding-evidence/1', site_release: sr, pages: { p: {} } });

async function put(store, key, value) {
  await putRecordAt(store, key, value);
}

async function putRaw(store, key, text) {
  await store.putCreateOnly(key, Buffer.from(text), 'application/json');
}

/** A live chain of releases a → b → c (c the first), each with one entry. */
async function chain(store, { skip = [] } = {}) {
  const links = [
    ['a', 'b'],
    ['b', 'c'],
    ['c', null],
  ];
  await put(store, 'refs/live.json', { site_release: SR('a'), generation: 3 });
  for (const [id, parent] of links) {
    if (!skip.includes(`sr:${id}`))
      await put(store, `site-releases/${SR(id)}.json`, release(parent && SR(parent), CR(id)));
    const entries = { [`/${id}`]: bound(id, USES(id)), [`/${id}-plain`]: plain(`${id}-plain`) };
    if (!skip.includes(`cr:${id}`)) await put(store, `content-releases/${CR(id)}.json`, { entries });
  }
}

async function preview(store, { withEvidence = true } = {}) {
  await put(store, 'refs/preview.json', { site_release: SR('p') });
  await put(store, `preview/site-releases/${SR('p')}.json`, release(null, CR('p')));
  await put(store, `preview/content-releases/${CR('p')}.json`, { entries: { '/p': bound('p', USES('5')) } });
  if (withEvidence) await put(store, `bindings/v1/evidence/${SR('p')}.json`, evidence(SR('p')));
}

const target = (c, channel = 'live') => ({
  site_release: SR(c),
  content_release: CR(c),
  code_release: 'cd_x',
  generation: 7,
  channel,
});

const op = (id, fields) => ({ operation_id: id, kind: 'content_publish', channel: 'live', snapshot: [], ...fields });

/** Each case: a store and the open operations. */
const CASES = {
  'an empty store': async () => [],
  'a live chain and a preview with evidence': async (store) => {
    await chain(store);
    await preview(store);
    return [];
  },
  'a missing release in the middle of the chain': async (store) => {
    await chain(store, { skip: ['sr:b'] });
    return [];
  },
  'a missing content release': async (store) => {
    await chain(store, { skip: ['cr:c'] });
    return [];
  },
  'a cycle in the chain': async (store) => {
    await put(store, 'refs/live.json', { site_release: SR('a') });
    await put(store, `site-releases/${SR('a')}.json`, release(SR('b'), CR('a')));
    await put(store, `site-releases/${SR('b')}.json`, release(SR('a'), CR('a')));
    await put(store, `content-releases/${CR('a')}.json`, { entries: {} });
    return [];
  },
  'a site release that is not JSON': async (store) => {
    await put(store, 'refs/live.json', { site_release: SR('a') });
    await putRaw(store, `site-releases/${SR('a')}.json`, '{not json');
    return [];
  },
  'a live ref that is not JSON': async (store) => {
    await putRaw(store, 'refs/live.json', '{not json');
    return [];
  },
  'a preview ref naming a missing release': async (store) => {
    await chain(store);
    await put(store, 'refs/preview.json', { site_release: SR('q') });
    return [];
  },
  'refs that name no site release': async (store) => {
    await put(store, 'refs/live.json', {});
    await put(store, 'refs/preview.json', { site_release: 42 });
    return [];
  },
  'a preview without evidence': async (store) => {
    await preview(store, { withEvidence: false });
    return [];
  },
  'evidence of another release': async (store) => {
    await preview(store, { withEvidence: false });
    await put(store, `bindings/v1/evidence/${SR('p')}.json`, evidence(SR('z')));
    return [];
  },
  'open operations of every kind': async (store) => {
    await chain(store);
    await put(store, `site-releases/${SR('t')}.json`, release(SR('a'), CR('t')));
    await put(store, `content-releases/${CR('t')}.json`, { entries: { '/t': bound('t', USES('6')) } });
    await put(store, `preview/content-releases/${CR('w')}.json`, { entries: { '/w': bound('w', USES('7')) } });
    await preview(store);
    return [
      op('op_1', { state: 'requested', snapshot: [{ entry: bound('s', USES('8')) }] }),
      op('op_2', { state: 'prepared', target: target('t') }),
      op('op_3', { state: 'requested', channel: 'preview', target: target('w', 'preview') }),
      op('op_4', { state: 'rebasing', target: target('n') }),
      op('op_5', { kind: 'site_migration', state: 'commit_unknown', migration: { preview: SR('p') } }),
    ];
  },
  'a prepared operation whose target is missing': async (store) => {
    await chain(store);
    return [op('op_1', { state: 'prepared', target: target('m') })];
  },
  'a migration whose reviewed preview is gone': async (store) => {
    await chain(store);
    return [op('op_1', { kind: 'site_migration', state: 'commit_pending', migration: { preview: SR('e') } })];
  },
  'a missing bound version before a missing release': async (store) => {
    await put(store, 'refs/live.json', { site_release: SR('a') });
    await put(store, `site-releases/${SR('a')}.json`, release(SR('b'), CR('a')));
    const entries = { '/a': bound('a', USES('a'), { events: VERSION }) };
    await put(store, `content-releases/${CR('a')}.json`, { entries });
    return [];
  },
  'a missing bound version only': async (store) => {
    await put(store, 'refs/live.json', { site_release: SR('a') });
    await put(store, `site-releases/${SR('a')}.json`, release(null, CR('a')));
    const entries = { '/a': bound('a', USES('a'), { events: VERSION }) };
    await put(store, `content-releases/${CR('a')}.json`, { entries });
    return [];
  },
};

/** A store that records the key of every get. */
function spied(store) {
  const reads = [];
  return {
    reads,
    store: {
      get(key, options) {
        reads.push(key);
        return store.get(key, options);
      },
    },
  };
}

async function outcome(scan, store, open) {
  const spy = spied(store);
  try {
    const roots = await scan(spy.store, open);
    return { roots: { keys: [...roots.keys].sort(), prefixes: [...roots.prefixes].sort() }, reads: spy.reads };
  } catch (error) {
    return { error: { type: error.constructor.name, message: error.message }, reads: spy.reads };
  }
}

for (const [name, setup] of Object.entries(CASES)) {
  test(`equivalence: ${name}`, async () => {
    const store = createMemoryStore();
    const open = await setup(store);
    const before = await outcome(oracleBindingRoots, store, open);
    const after = await outcome(retainedBindingRoots, store, open);
    assert.deepEqual(after, before);
  });
}

test('equivalence covers answers and refusals both', async () => {
  const kinds = new Set();
  for (const setup of Object.values(CASES)) {
    const store = createMemoryStore();
    const result = await outcome(retainedBindingRoots, store, await setup(store));
    kinds.add(result.error ? result.error.type : 'roots');
  }
  assert.deepEqual([...kinds].sort(), ['Error', 'RetentionIncomplete', 'SyntaxError', 'VersionRecordMissing', 'roots']);
});

async function channelsOf(store, open, policy) {
  const out = [];
  for await (const channel of retainedChannels(store, open, policy)) {
    const pages = [];
    for await (const entry of channel.entries()) pages.push(entry.page_id);
    const { entries: _entries, ...facts } = channel;
    out.push({ ...facts, pages });
  }
  return out;
}

test('each channel says why it is retained, with its release, prefix, evidence and operation', async () => {
  const store = createMemoryStore();
  const open = await CASES['open operations of every kind'](store);
  const channels = await channelsOf(store, open);
  const summary = channels.map((c) => [c.reason, c.siteRelease, c.prefix, c.evidence, c.operation, c.generation]);
  assert.deepEqual(summary, [
    ['live', SR('a'), '', null, null, 3],
    ['history', SR('b'), '', null, null, null],
    ['history', SR('c'), '', null, null, null],
    ['preview', SR('p'), 'preview/', SR('p'), null, null],
    ['operation', null, '', null, 'op_1', null],
    ['operation', null, '', null, 'op_2', null],
    ['operation', SR('t'), '', null, 'op_2', 7],
    ['operation', null, 'preview/', null, 'op_3', null],
    ['operation', null, 'preview/', SR('w'), 'op_3', 7],
    ['operation', null, '', null, 'op_4', null],
    ['operation', null, '', null, 'op_5', null],
    ['migration-preview', SR('p'), 'preview/', SR('p'), 'op_5', null],
  ]);
  assert.deepEqual(channels[0].pages, ['a', 'a-plain'], 'every entry, bound or not');
  assert.equal(channels[0].contentRelease, CR('a'));
});

test('report: a missing release breaks the history there, and the scan goes on to the preview', async () => {
  const store = createMemoryStore();
  await chain(store, { skip: ['sr:b'] });
  await preview(store);
  const problems = [];
  const channels = await channelsOf(store, [], { mode: 'report', report: (p) => problems.push(p) });
  assert.deepEqual(
    channels.map((c) => c.reason),
    ['live', 'preview'],
  );
  assert.deepEqual(
    problems.map((p) => [p.code, p.key]),
    [
      ['RETAINED_RELEASE_MISSING', `site-releases/${SR('b')}.json`],
      ['HISTORY_BROKEN', `site-releases/${SR('b')}.json`],
    ],
  );
});

test('report: a cycle, a record that is not JSON and a missing target are reported, never thrown', async () => {
  const problems = [];
  const policy = { mode: 'report', report: (p) => problems.push(p.code) };
  for (const name of ['a cycle in the chain', 'a site release that is not JSON', 'a live ref that is not JSON']) {
    const store = createMemoryStore();
    await channelsOf(store, await CASES[name](store), policy);
  }
  const store = createMemoryStore();
  const channels = await channelsOf(store, await CASES['a prepared operation whose target is missing'](store), policy);
  assert.equal(channels.at(-1).operation, 'op_1', 'the snapshot channel of the operation is still given');
  assert.deepEqual(problems, [
    'HISTORY_BROKEN',
    'RECORD_INVALID',
    'HISTORY_BROKEN',
    'RECORD_INVALID',
    'RETAINED_RELEASE_MISSING',
  ]);
});

test('channels are read one at a time: the next release is read only when it is asked for', async () => {
  const store = createMemoryStore();
  await chain(store);
  const spy = spied(store);
  const iterator = retainedChannels(spy.store, [])[Symbol.asyncIterator]();
  await iterator.next();
  assert.deepEqual(spy.reads, ['refs/live.json', `site-releases/${SR('a')}.json`, `content-releases/${CR('a')}.json`]);
  await iterator.return();
});

test('report: structurally invalid records are reported and skipped; fail-closed still throws as before', async () => {
  const store = createMemoryStore();
  await put(store, 'refs/live.json', { site_release: SR('a') });
  await put(store, `site-releases/${SR('a')}.json`, release(SR('b'), CR('a')));
  await put(store, `content-releases/${CR('a')}.json`, { entries: null });
  await put(store, 'refs/preview.json', { site_release: SR('p') });
  await put(store, `preview/site-releases/${SR('p')}.json`, release(null, 'cr_not-an-id'));
  const open = [op('op_1', { state: 'requested', target: { ...target('t'), site_release: '../x' } })];
  const problems = [];
  const channels = await channelsOf(store, open, { mode: 'report', report: (p) => problems.push(p.code) });
  assert.deepEqual(
    channels.map((c) => c.reason),
    ['operation'],
  );
  assert.deepEqual(problems, ['RECORD_INVALID', 'HISTORY_BROKEN', 'RECORD_INVALID', 'RECORD_INVALID']);
  await assert.rejects(retainedBindingRoots(store, open), TypeError, 'the collector fails as it always did');
});

test('report: refs that name no site release are RECORD_INVALID of the ref, never absent channels', async () => {
  const store = createMemoryStore();
  await put(store, 'refs/live.json', {});
  await put(store, 'refs/preview.json', { site_release: 42 });
  const problems = [];
  const channels = await channelsOf(store, [], { mode: 'report', report: (p) => problems.push([p.code, p.key]) });
  assert.deepEqual(channels, []);
  assert.deepEqual(problems, [
    ['RECORD_INVALID', 'refs/live.json'],
    ['RECORD_INVALID', 'refs/preview.json'],
  ]);
});

test('report: a ref holding JSON null is RECORD_INVALID of the ref; fail-closed reads it as no channel', async () => {
  const store = createMemoryStore();
  await putRaw(store, 'refs/live.json', 'null');
  await putRaw(store, 'refs/preview.json', 'null');
  const problems = [];
  const channels = await channelsOf(store, [], { mode: 'report', report: (p) => problems.push([p.code, p.key]) });
  assert.deepEqual(channels, []);
  assert.deepEqual(problems, [
    ['RECORD_INVALID', 'refs/live.json'],
    ['RECORD_INVALID', 'refs/preview.json'],
  ]);
  assert.deepEqual(await retainedBindingRoots(store, []), await retainedBindingRoots(createMemoryStore(), []));
});
