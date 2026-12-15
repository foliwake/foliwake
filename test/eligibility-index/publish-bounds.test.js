// The catch-up's bounds and the parent filter: no root is accepted past the
// deadline (a late read, a late rebuild, a slow summary merge, a late build); record bytes are reserved from the
// store's size before an eager store reads them, and a store that cannot say a size is not walked; a malformed
// starting release or a record canonical JSON refuses is unreadable; the parent's own media hide a candidate
// only when its content record is exactly the parent's; a content release read once is not read again.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';

import { withinDeadline } from '../../dist/publish/eligibility-plan-parts.js';
import { randomHex, seeded } from './helpers.js';
import { history, slowOn, stepOver, tamperable } from './history.js';
import { newCodeId, newSrId, putContent, putSiteRelease, readIndex, siteRelease } from './store-helpers.js';

const random = seeded(23);
const media = (count = 1) => Array.from({ length: count }, () => `media/${randomHex(random, 64)}.png`);
const keyOf = (digest) => `eligibility/sha256/${digest.slice('sha256:'.length)}`;
const EPOCH_7 = { eligibility: { epoch: 7, unindexed: 'overflow' } };

/** A history whose catch-up reads of `match` take 40 s once armed. */
function slowHistory(match) {
  const clock = { now: 0 };
  const store = slowOn(tamperable(), clock, match);
  return { clock, store, chain: history(store, 'live', { nowMs: () => clock.now }) };
}

test('a late content read: the catch-up gives no root', async () => {
  const { clock, chain } = slowHistory((key) => key.startsWith('content-releases/'));
  await chain.commit({ code: newCodeId(), kind: 'code_release', legacy: true });
  for (let at = 0; at < 3; at += 1) await chain.commit({ media: media(1), legacy: true });
  clock.armed = true;
  const written = await chain.commit({ media: media(1) });
  assert.equal(written.record.eligibility, undefined);
  assert.match(written.intent.eligibility_warnings[0].message, /time bound/);
});

test('a late rebuild gives { epoch, unindexed: damaged_base }', async () => {
  const { clock, store, chain } = slowHistory((key) => key.startsWith('content-releases/'));
  await chain.commit({ code: newCodeId(), kind: 'code_release' });
  const parent = await chain.commit({ media: media(1) });
  store.hide(keyOf(parent.record.eligibility.root));
  clock.armed = true;
  const written = await chain.commit({ media: media(1) });
  assert.deepEqual(written.record.eligibility, { epoch: 0, unindexed: 'damaged_base' });
});

test('a slow summary merge gives { epoch, unindexed: damaged_base }', async () => {
  const { clock, chain } = slowHistory((key) => key.startsWith('eligibility/sha256/'));
  await chain.commit({ code: newCodeId(), kind: 'code_release', media: media(1) });
  await chain.commit({ media: media(1), legacy: true });
  clock.armed = true;
  const written = await chain.commit({ media: media(1) });
  assert.deepEqual(written.record.eligibility, { epoch: 0, unindexed: 'damaged_base' });
});

test('a plan finished after the deadline is not accepted with a root', () => {
  const plan = { field: { epoch: 3, root: `sha256:${'a'.repeat(64)}` }, pieces: [{}], warnings: [] };
  const budget = { deadline: 10, nowMs: () => 11 };
  assert.deepEqual(withinDeadline(plan, budget).field, { epoch: 3, unindexed: 'damaged_base' });
  assert.equal(withinDeadline(plan, { deadline: 10, nowMs: () => 10 }), plan);
});

/** A store that reads every object whole when it is opened (as the SQLite store does), counting the bytes. */
function eager(base) {
  const consumed = { bytes: 0 };
  const isRecord = (key) => /^(site|content)-releases\//.test(key);
  const count = (key, result) => {
    if (result.status === 'ok' && isRecord(key)) consumed.bytes += result.body.byteLength;
    return result;
  };
  const store = {
    ...base,
    kind: base.kind,
    log: base.log,
    keys: () => base.keys(),
    get: async (key) => count(key, await base.get(key)),
    async getStream(key) {
      const got = count(key, await base.get(key));
      if (got.status !== 'ok') return got;
      const stream = new ReadableStream({ start: (c) => (c.enqueue(got.body), c.close()) });
      return { status: 'ok', stream, size: got.body.byteLength, token: null, contentRange: null, contentType: null };
    },
  };
  return { store, consumed };
}

test('an eager store is never asked for record bytes beyond the budget; without a size, no walk', async () => {
  const base = tamperable();
  const chain = history(base, 'live');
  await chain.commit({ code: newCodeId(), kind: 'code_release', legacy: true });
  for (let at = 0; at < 6; at += 1) await chain.commit({ media: media(40), legacy: true });
  const code = chain.releases[0].record.code_release;
  const { store, consumed } = eager(base);
  const bounded = history(store, 'live', { bounds: { releases: 32, bytes: 6000, ms: 30_000 } });
  const written = await bounded.commit({ parent: chain.head(), code, media: media(1) });
  assert.equal(written.record.eligibility, undefined);
  assert.ok(consumed.bytes <= 6000, `the store read ${consumed.bytes} bytes of records, bound 6000`);

  const sizeless = { ...eager(base).store, head: undefined };
  const unbounded = await history(sizeless, 'live').commit({ parent: chain.head(), code, media: media(1) });
  assert.equal(unbounded.record.eligibility, undefined);
  assert.match(unbounded.intent.eligibility_warnings[0].message, /no size request/);
});

test('a malformed starting release, or a record canonical JSON refuses, is unreadable', async () => {
  const store = tamperable();
  const chain = history(store, 'live');
  await chain.commit({ code: newCodeId(), kind: 'code_release', legacy: true });
  const content = chain.releases[0].record.content_release;
  const bad = newSrId();
  await putSiteRelease(store, 'live', bad, siteRelease({ parent: chain.head(), content, code: null }));
  const fromBad = await history(store, 'live').commit({ parent: bad, code: newCodeId(), media: media(1) });
  assert.equal(fromBad.record.eligibility, undefined);
  assert.match(fromBad.intent.eligibility_warnings[0].message, /no valid code release/);

  await chain.commit({ media: media(1), legacy: true, extra: EPOCH_7 });
  const bytes = Buffer.from('{"entries":{},"html_contract":0.5,"schema":"content-release/1"}');
  const floatId = `cr_${createHash('sha256').update(bytes).digest('hex')}`;
  await store.putCreateOnly(`content-releases/${floatId}.json`, bytes);
  const floating = newSrId();
  const record = siteRelease({ parent: chain.head(), content: floatId, code: chain.releases[0].record.code_release });
  await putSiteRelease(store, 'live', floating, record);
  const kept = await history(store, 'live').commit({ parent: floating, code: record.code_release, media: media(1) });
  assert.deepEqual(kept.record.eligibility, { epoch: 7, unindexed: 'damaged_base' });
});

test("the parent's media hide a candidate only when its content record is exactly the parent's", async () => {
  const store = tamperable();
  const chain = history(store, 'live');
  await chain.commit({ code: newCodeId(), kind: 'code_release' });
  const parent = await chain.commit({ media: [] });
  const added = media(1)[0];
  const forgedEntries = { '/x': { page_id: 'x', body: 'sha256:00', metadata: {}, media: [added] } };
  const forged = { schema: 'content-release/1', html_contract: 2, entries: forgedEntries };
  const content = await putContent(store, 'live', [added]);
  const code = parent.record.code_release;
  const record = siteRelease({ parent: parent.id, content: content.id, code });
  const forgedParent = { id: parent.id, record: parent.record, content: forged };
  const { attachEligibility } = stepOver(store);
  await attachEligibility({}, record, { channel: 'live', parent: forgedParent, content: content.record });
  const sets = (await readIndex(store, 'live', record.eligibility.root)).sets;
  assert.ok(sets.media.includes(added.slice('media/'.length)), 'the new key is merged, not filtered out');
});

test("a content record that is not the release's content release never gives members: the step refuses", async () => {
  const store = tamperable();
  const chain = history(store, 'live');
  await chain.commit({ code: newCodeId(), kind: 'code_release' });
  const parent = await chain.commit({ media: [] });
  const unlisted = media(1)[0];
  const other = await putContent(store, 'live', [unlisted]);
  const code = parent.record.code_release;
  const record = siteRelease({ parent: parent.id, content: parent.record.content_release, code });
  const before = store.keys().filter((key) => key.startsWith('eligibility/')).length;
  const { attachEligibility } = stepOver(store);
  const request = { channel: 'live', parent: { id: parent.id, record: parent.record }, content: other.record };
  await assert.rejects(attachEligibility({}, record, request), /not the new release's content release/);
  assert.equal(record.eligibility, undefined);
  assert.equal(store.keys().filter((key) => key.startsWith('eligibility/')).length, before, 'nothing written');
});

test('a content release read before an unusable summary is not read again: an exact byte budget suffices', async () => {
  const store = tamperable();
  const chain = history(store, 'live');
  const first = await chain.commit({ code: newCodeId(), kind: 'code_release', legacy: true, media: media(1) });
  const shared = media(30);
  const summary = await chain.commit({
    media: shared,
    legacy: true,
    extra: { eligibility: { epoch: 2, unindexed: 'overflow' } },
  });
  const repeat = await chain.commit({ media: shared, legacy: true });
  const size = async (key) => (await store.head(key)).size;
  const contentKey = (sr) => `content-releases/${sr.record.content_release}.json`;
  const exact =
    (await size(`site-releases/${summary.id}.json`)) +
    (await size(`site-releases/${first.id}.json`)) +
    (await size(contentKey(summary))) +
    (await size(contentKey(first)));
  const code = first.record.code_release;
  const bounded = history(store, 'live', { bounds: { releases: 32, bytes: exact, ms: 30_000 } });
  const written = await bounded.commit({ parent: repeat.id, code, media: media(1) });
  assert.equal(written.record.eligibility.epoch, 2);
  assert.ok(written.record.eligibility.root, JSON.stringify(written.intent));
});

/** A store whose reads of keys `match` selects never answer, counting how many were started. */
function stalling(base, match) {
  const started = { count: 0 };
  const never = new Promise(() => {});
  const stall = (key, read) => {
    if (!match(key)) return read();
    started.count += 1;
    return never;
  };
  const store = {
    ...base,
    kind: base.kind,
    log: base.log,
    keys: () => base.keys(),
    get: (key) => stall(key, () => base.get(key)),
    getStream: (key, options) => stall(key, () => base.getStream(key, options)),
    head: (key) => stall(key, () => base.head(key)),
  };
  return { store, started };
}

const SHORT = { releases: 32, bytes: 1 << 26, ms: 60 };

test('a stalled head record read: the immediate parent and an older release, within the deadline', async () => {
  const base = tamperable();
  const chain = history(base, 'live');
  await chain.commit({ code: newCodeId(), kind: 'code_release', legacy: true });
  const older = await chain.commit({ media: media(1), legacy: true });
  const parent = await chain.commit({ media: media(1), legacy: true });
  const code = parent.record.code_release;
  for (const stalled of [parent.id, older.id]) {
    const { store } = stalling(base, (key) => key === `eligibility/heads/${stalled}.json`);
    const started = Date.now();
    const written = await history(store, 'live', { bounds: SHORT }).commit({
      parent: parent.id,
      code,
      media: media(1),
    });
    assert.ok(Date.now() - started < 2000, 'the publish does not wait for the stalled read');
    assert.equal(written.record.eligibility, undefined);
    assert.match(written.intent.eligibility_warnings.at(-1).message, /time bound/);
  }
});

test('after the deadline no further index read is started', async () => {
  const base = tamperable();
  const chain = history(base, 'live');
  const first = await chain.commit({ code: newCodeId(), kind: 'code_release', media: media(3000) });
  await chain.commit({ media: media(400), legacy: true });
  const rootKey = keyOf(first.record.eligibility.root);
  const shardKey = (key) => key.startsWith('eligibility/sha256/') && key !== rootKey;
  const { store, started } = stalling(base, shardKey);
  const code = first.record.code_release;
  const written = await history(store, 'live', { bounds: SHORT }).commit({
    parent: chain.head(),
    code,
    media: media(1),
  });
  assert.deepEqual(written.record.eligibility, { epoch: 0, unindexed: 'damaged_base' });
  assert.ok(started.count <= 4, `${started.count} shard reads started; the lanes are 4`);
});

test('an oversized index piece is refused from its size: an eager store never reads its bytes', async () => {
  const base = tamperable();
  const chain = history(base, 'live');
  await chain.commit({ code: newCodeId(), kind: 'code_release', media: media(2) });
  const parent = await chain.commit({ media: media(1) });
  const root = keyOf(parent.record.eligibility.root);
  base.replace(root, Buffer.alloc(5 * 1024 * 1024, 0x20));
  const opened = [];
  const { store } = eager(base);
  const watched = {
    ...store,
    get: (key) => (opened.push(key), store.get(key)),
    getStream: (key, o) => (opened.push(key), store.getStream(key, o)),
  };
  const code = parent.record.code_release;
  const written = await history(watched, 'live').commit({ parent: parent.id, code, media: media(1) });
  assert.ok(!opened.includes(root), 'the oversized root was never opened');
  assert.ok(written.intent.eligibility_warnings[0].message.includes('oversize'));
});

test('a key already holding an object of another size is a conflict found without reading it', async () => {
  for (const which of ['root', 'shard']) {
    const base = tamperable();
    const chain = history(base, 'live');
    await chain.commit({ code: newCodeId(), kind: 'code_release', media: media(2) });
    const parent = await chain.commit({ media: media(1) });
    const root = await readIndex(base, 'live', parent.record.eligibility.root);
    const key = which === 'root' ? keyOf(parent.record.eligibility.root) : keyOf(root.root.sets.media.shards[0]);
    base.replace(key, Buffer.alloc(5 * 1024 * 1024, 0x20));
    const opened = [];
    const { store } = eager(base);
    const watched = {
      ...store,
      get: (k) => (opened.push(k), store.get(k)),
      getStream: (k, o) => (opened.push(k), store.getStream(k, o)),
    };
    // The same sets again (an older release's media): the rebuilt layout names the damaged digest again.
    const code = parent.record.code_release;
    const older = chain.releases[0].media;
    const again = await history(watched, 'live').commit({ parent: parent.id, code, media: older });
    assert.deepEqual(again.record.eligibility, { epoch: 0, unindexed: 'damaged_base' }, which);
    assert.ok(!opened.includes(key), `the oversized ${which} was never read`);
  }
});

test('a digest-valid null content record is unreadable, in a catch-up and in a rebuild', async () => {
  const store = tamperable();
  const chain = history(store, 'live');
  await chain.commit({ code: newCodeId(), kind: 'code_release' });
  await chain.commit({ media: media(1), legacy: true, extra: EPOCH_7 });
  const nullId = `cr_${createHash('sha256').update('null').digest('hex')}`;
  await store.putCreateOnly(`content-releases/${nullId}.json`, Buffer.from('null'));
  const code = chain.releases[0].record.code_release;
  const fieldless = newSrId();
  await putSiteRelease(store, 'live', fieldless, siteRelease({ parent: chain.head(), content: nullId, code }));
  const caught = await history(store, 'live').commit({ parent: fieldless, code, media: media(1) });
  assert.deepEqual(caught.record.eligibility, { epoch: 7, unindexed: 'damaged_base' });

  const indexed = await history(store, 'live').commit({ parent: chain.releases[0].id, code, media: media(1) });
  const broken = newSrId();
  const record = siteRelease({
    parent: chain.releases[0].id,
    content: nullId,
    code,
    extra: { eligibility: indexed.record.eligibility },
  });
  await putSiteRelease(store, 'live', broken, record);
  store.hide(keyOf(indexed.record.eligibility.root));
  const rebuilt = await history(store, 'live').commit({ parent: broken, code, media: media(1) });
  assert.deepEqual(rebuilt.record.eligibility, { epoch: 0, unindexed: 'damaged_base' });
});

test('a store with no size request gets no index at all: no field, a warning', async () => {
  const base = tamperable();
  const chain = history(base, 'live');
  await chain.commit({ code: newCodeId(), kind: 'code_release', media: media(1) });
  const sizeless = { ...base, head: undefined };
  const code = chain.releases[0].record.code_release;
  const written = await history(sizeless, 'live').commit({ parent: chain.head(), code, media: media(1) });
  assert.equal(written.record.eligibility, undefined);
  assert.deepEqual(
    written.intent.eligibility_warnings.map((w) => w.code),
    ['ELIGIBILITY_STORE_UNSUPPORTED'],
  );
});

test('an oversized object that appears at a key after its size was asked is still never read', async () => {
  const base = tamperable();
  const chain = history(base, 'live');
  await chain.commit({ code: newCodeId(), kind: 'code_release', media: media(2) });
  const parent = await chain.commit({ media: media(1) });
  const rootKey = keyOf(parent.record.eligibility.root);
  base.replace(rootKey, Buffer.alloc(5 * 1024 * 1024, 0x20));
  const opened = [];
  let firstHead = true;
  const racing = {
    ...base,
    // The first size request says "missing": the object appears between it and the create-only write.
    head: async (key) => (key === rootKey && firstHead ? ((firstHead = false), { status: 'missing' }) : base.head(key)),
    get: (key) => (opened.push(key), base.get(key)),
    getStream: (key, options) => (opened.push(key), base.getStream(key, options)),
  };
  const code = parent.record.code_release;
  const again = await history(racing, 'live').commit({ parent: parent.id, code, media: chain.releases[0].media });
  assert.deepEqual(again.record.eligibility, { epoch: 0, unindexed: 'damaged_base' });
  assert.ok(!opened.includes(rootKey), 'the oversized object was never read');
});

test('a parent value nested deeper than a serializer can go is unreadable, the epoch kept', async () => {
  const store = tamperable();
  const chain = history(store, 'live');
  await chain.commit({ code: newCodeId(), kind: 'code_release', legacy: true });
  const code = chain.releases[0].record.code_release;
  const content = chain.releases[0].record.content_release;
  const deep = `${'['.repeat(20_000)}${']'.repeat(20_000)}`;
  const bad = newSrId();
  const record = siteRelease({ parent: null, content, code });
  const bytes = JSON.stringify(record).replace('"parent":null', `"parent":${deep}`);
  await store.putCreateOnly(`site-releases/${bad}.json`, Buffer.from(bytes));
  const summary = newSrId();
  const rootless = { eligibility: { epoch: 7, unindexed: 'overflow' } };
  await putSiteRelease(store, 'live', summary, siteRelease({ parent: bad, content, code, extra: rootless }));
  const fieldless = newSrId();
  await putSiteRelease(store, 'live', fieldless, siteRelease({ parent: summary, content, code }));
  const caught = await history(store, 'live').commit({ parent: fieldless, code, media: media(1) });
  assert.deepEqual(caught.record.eligibility, { epoch: 7, unindexed: 'overflow' });
  assert.match(caught.intent.eligibility_warnings[0].message, /invalid parent \(a list\)/);

  const indexed = await history(store, 'live').commit({ parent: null, code, media: media(1) });
  const broken = newSrId();
  const field = { eligibility: indexed.record.eligibility };
  await putSiteRelease(store, 'live', broken, siteRelease({ parent: bad, content, code, extra: field }));
  store.hide(keyOf(indexed.record.eligibility.root));
  const rebuilt = await history(store, 'live').commit({ parent: broken, code, media: media(1) });
  assert.deepEqual(rebuilt.record.eligibility, { epoch: 0, unindexed: 'damaged_base' });
});

test('a conflicting index object is reported as a store integrity failure; an unreadable one too', async () => {
  const { onStoreIntegrityFailure } = await import('@foliwake/versioned-repository/store');
  const base = tamperable();
  const chain = history(base, 'live');
  await chain.commit({ code: newCodeId(), kind: 'code_release', media: media(2) });
  const parent = await chain.commit({ media: media(1) });
  const reported = [];
  const stop = onStoreIntegrityFailure((store) => reported.push(store));
  try {
    base.replace(keyOf(parent.record.eligibility.root), Buffer.alloc(64, 0x20));
    const code = parent.record.code_release;
    const again = await history(base, 'live').commit({ parent: parent.id, code, media: chain.releases[0].media });
    assert.equal(again.record.eligibility.unindexed, 'damaged_base');
    assert.ok(reported.length >= 1, 'the conflict is reported');

    // "exists" for an object that cannot be read: reported too, and the write fails.
    const ghost = {
      ...base,
      putCreateOnly: async () => ({ status: 'exists' }),
      getStream: async () => ({ status: 'missing' }),
    };
    const before = reported.length;
    await assert.rejects(history(ghost, 'live').commit({ parent: null, code, media: media(1) }), /cannot be read/);
    assert.ok(reported.length > before);
  } finally {
    stop();
  }
});

test('damage found in an inherited root or shard is reported as an integrity failure, even when rebuilt', async () => {
  const { onStoreIntegrityFailure } = await import('@foliwake/versioned-repository/store');
  for (const which of ['root', 'shard']) {
    const base = tamperable();
    const chain = history(base, 'live');
    await chain.commit({ code: newCodeId(), kind: 'code_release', media: media(2) });
    const parent = await chain.commit({ media: media(1) });
    const index = await readIndex(base, 'live', parent.record.eligibility.root);
    const key = which === 'root' ? keyOf(parent.record.eligibility.root) : keyOf(index.root.sets.media.shards[0]);
    base.replace(key, Buffer.from('{"schema":"eligibility-shard/1"}'));
    const reported = [];
    const stop = onStoreIntegrityFailure((store) => reported.push(store));
    try {
      const code = parent.record.code_release;
      // New members: the rebuilt layout names new digests, so no create-only conflict reports it instead.
      const rebuilt = await history(base, 'live').commit({ parent: parent.id, code, media: media(1) });
      assert.ok(rebuilt.record.eligibility.root, which);
      assert.ok(reported.length >= 1, `the damaged ${which} is reported`);
    } finally {
      stop();
    }
  }
});

test('an "exists" answer for an unreadable index object invalidates the store capabilities', async () => {
  const { ensureStoreCapabilities, setStoreIdentity } = await import('@foliwake/versioned-repository/store');
  const base = tamperable();
  const chain = history(base, 'live');
  await chain.commit({ code: newCodeId(), kind: 'code_release', media: media(1) });
  const ghost = {
    ...base,
    putCreateOnly: async () => ({ status: 'exists' }),
    getStream: async () => ({ status: 'missing' }),
  };
  setStoreIdentity(ghost, `eligibility-test-${randomHex(random, 8)}`);
  let probes = 0;
  const probe = async () => ((probes += 1), { ok: true, failures: [] });
  await ensureStoreCapabilities(ghost, { probe, ttlMs: 60_000 });
  await ensureStoreCapabilities(ghost, { probe, ttlMs: 60_000 });
  assert.equal(probes, 1, 'cached');
  const code = chain.releases[0].record.code_release;
  await assert.rejects(history(ghost, 'live').commit({ parent: null, code, media: media(1) }), /cannot be read/);
  await ensureStoreCapabilities(ghost, { probe, ttlMs: 60_000 });
  assert.equal(probes, 2, 'probed again after the invalidation');
});

test('reported: a history record not what its id says, a missing shard beside a stalled one', async () => {
  const { onStoreIntegrityFailure } = await import('@foliwake/versioned-repository/store');
  const reported = [];
  const stop = onStoreIntegrityFailure((store) => reported.push(store));
  try {
    const store = tamperable();
    const chain = history(store, 'live');
    await chain.commit({ code: newCodeId(), kind: 'code_release', legacy: true });
    const fieldless = await chain.commit({ media: media(1), legacy: true });
    const other = await putContent(store, 'live', media(1));
    // Another content release's bytes under this id.
    store.replace(`content-releases/${fieldless.record.content_release}.json`, JSON.stringify(other.record));
    const code = fieldless.record.code_release;
    const caught = await history(store, 'live').commit({ parent: fieldless.id, code, media: media(1) });
    assert.equal(caught.record.eligibility, undefined);
    assert.equal(reported.length, 1, 'the content record that does not hash to its id is reported');

    const base = tamperable();
    const split = history(base, 'live');
    const first = await split.commit({ code: newCodeId(), kind: 'code_release', media: media(3000) });
    await split.commit({ media: media(400), legacy: true });
    const root = await readIndex(base, 'live', first.record.eligibility.root);
    const [missingShard, ...rest] = root.root.sets.media.shards.filter(Boolean);
    base.hide(keyOf(missingShard));
    const stalledKeys = new Set(rest.map(keyOf));
    const { store: stalled } = stalling(base, (key) => stalledKeys.has(key));
    const before = reported.length;
    const parent = split.head();
    await history(stalled, 'live', { bounds: SHORT }).commit({
      parent,
      code: first.record.code_release,
      media: media(1),
    });
    assert.ok(reported.length > before, 'the missing shard is reported though a sibling timed out');
  } finally {
    stop();
  }
});

test('a history record that is not JSON, or a shard of other bytes beside a stalled one, is reported', async () => {
  const { onStoreIntegrityFailure } = await import('@foliwake/versioned-repository/store');
  const reported = [];
  const stop = onStoreIntegrityFailure((store) => reported.push(store));
  try {
    const store = tamperable();
    const chain = history(store, 'live');
    await chain.commit({ code: newCodeId(), kind: 'code_release', legacy: true });
    const fieldless = await chain.commit({ media: media(1), legacy: true });
    store.replace(`content-releases/${fieldless.record.content_release}.json`, '{');
    const code = fieldless.record.code_release;
    const caught = await history(store, 'live').commit({ parent: fieldless.id, code, media: media(1) });
    assert.equal(caught.record.eligibility, undefined);
    assert.equal(reported.length, 1, 'the content record that is not JSON is reported');

    const base = tamperable();
    const split = history(base, 'live');
    const first = await split.commit({ code: newCodeId(), kind: 'code_release', media: media(3000) });
    await split.commit({ media: media(400), legacy: true });
    const root = await readIndex(base, 'live', first.record.eligibility.root);
    const [wrongShard, ...rest] = root.root.sets.media.shards.filter(Boolean);
    base.replace(keyOf(wrongShard), '{}');
    const stalledKeys = new Set(rest.map(keyOf));
    const { store: stalled } = stalling(base, (key) => stalledKeys.has(key));
    const before = reported.length;
    const parent = split.head();
    await history(stalled, 'live', { bounds: SHORT }).commit({
      parent,
      code: first.record.code_release,
      media: media(1),
    });
    assert.ok(reported.length > before, 'the shard of other bytes is reported though a sibling timed out');
  } finally {
    stop();
  }
});

test('damaged stored records met by the step are reported: parent content, site release, head record', async () => {
  const { onStoreIntegrityFailure } = await import('@foliwake/versioned-repository/store');
  const reported = [];
  const stop = onStoreIntegrityFailure((store) => reported.push(store));
  const reportedBy = async (what, run) => {
    const before = reported.length;
    await run();
    assert.ok(reported.length > before, what);
  };
  try {
    // The parent's content record is not JSON (read for the parent filter): the publish stops, reported.
    const a = tamperable();
    const indexed = history(a, 'preview');
    const first = await indexed.commit({ code: newCodeId(), kind: 'preview', media: media(1) });
    a.replace(`preview/content-releases/${first.record.content_release}.json`, '{');
    const content = await putContent(a, 'preview', media(1));
    const next = siteRelease({ parent: first.id, content: content.id, code: first.record.code_release });
    const parent = { id: first.id, record: first.record };
    const attach = () =>
      stepOver(a).attachEligibility({}, next, { channel: 'preview', parent, content: content.record });
    await reportedBy('parent content not JSON', () => assert.rejects(attach(), SyntaxError));

    // A code promotion keeps the parent's content: a stored record that is not what its id says is reported.
    const b = tamperable();
    const live = history(b, 'live');
    const base = await live.commit({ code: newCodeId(), kind: 'code_release', media: media(1) });
    const forged = (await putContent(b, 'live', media(1))).record;
    const promoted = siteRelease({ parent: base.id, content: base.record.content_release, code: newCodeId() });
    const keep = { id: base.id, record: base.record, content: forged };
    const promote = () =>
      stepOver(b).attachEligibility({}, promoted, { channel: 'live', parent: keep, content: forged });
    await reportedBy('promoted content of other bytes', () => assert.rejects(promote(), TypeError));

    // A history site release without its fields: the catch-up stops without a root, reported.
    const c = tamperable();
    const old = history(c, 'live');
    await old.commit({ code: newCodeId(), kind: 'code_release', legacy: true });
    const hollow = await old.commit({ media: media(1), legacy: true });
    await old.commit({ media: media(1), legacy: true });
    c.replace(`site-releases/${hollow.id}.json`, '{}');
    await reportedBy('site release without fields', async () => {
      const caught = await old.commit({ media: media(1) });
      assert.equal(caught.record.eligibility, undefined);
    });

    // A head record that is not JSON: refused (the step rebuilds from the records), reported.
    const d = tamperable();
    const headed = history(d, 'live');
    await headed.commit({ code: newCodeId(), kind: 'code_release', legacy: true });
    const tip = await headed.commit({ media: media(1), legacy: true });
    d.replace(`eligibility/heads/${tip.id}.json`, '{');
    await reportedBy('head record not JSON', async () => {
      const rebuilt = await headed.commit({ media: media(1) });
      assert.ok(rebuilt.record.eligibility?.root, 'rebuilt from the records');
    });
  } finally {
    stop();
  }
});

test('a broken parent link in history is reported; a caller error with the parent content is not', async () => {
  const { onStoreIntegrityFailure } = await import('@foliwake/versioned-repository/store');
  const reported = [];
  const stop = onStoreIntegrityFailure((store) => reported.push(store));
  try {
    const c = tamperable();
    const old = history(c, 'live');
    await old.commit({ code: newCodeId(), kind: 'code_release', legacy: true });
    const unlinked = await old.commit({ media: media(1), legacy: true });
    await old.commit({ media: media(1), legacy: true });
    const { parent: _dropped, ...withoutParent } = unlinked.record;
    c.replace(`site-releases/${unlinked.id}.json`, JSON.stringify(withoutParent));
    const caught = await old.commit({ media: media(1) });
    assert.equal(caught.record.eligibility, undefined);
    assert.equal(reported.length, 1, 'the release without a parent link is reported');

    // The caller's error (its own content id beside the parent's intact record) is a TypeError, not damage.
    const b = tamperable();
    const live = history(b, 'live');
    const base = await live.commit({ code: newCodeId(), kind: 'code_release', media: media(1) });
    const stored = await (
      await import('./store-helpers.js')
    ).getJson(b, `content-releases/${base.record.content_release}.json`);
    const other = await putContent(b, 'live', media(1));
    const next = siteRelease({ parent: base.id, content: other.id, code: base.record.code_release });
    const parent = { id: base.id, record: base.record, content: stored };
    const attach = () => stepOver(b).attachEligibility({}, next, { channel: 'live', parent, content: stored });
    await assert.rejects(attach(), TypeError);
    assert.equal(reported.length, 1, 'no integrity report for a caller error');
  } finally {
    stop();
  }
});

test('a missing site or content release in history is reported; the publish writes no root', async () => {
  const { onStoreIntegrityFailure } = await import('@foliwake/versioned-repository/store');
  const reported = [];
  const stop = onStoreIntegrityFailure((store) => reported.push(store));
  try {
    for (const lost of ['site', 'content']) {
      const c = tamperable();
      const old = history(c, 'live');
      await old.commit({ code: newCodeId(), kind: 'code_release', legacy: true });
      const gone = await old.commit({ media: media(2), legacy: true });
      await old.commit({ media: media(1), legacy: true });
      const key =
        lost === 'site'
          ? `site-releases/${gone.id}.json`
          : `content-releases/${gone.record.content_release}.json`;
      c.hide(key);
      const before = reported.length;
      const caught = await old.commit({ media: media(1) });
      assert.equal(caught.record.eligibility?.root, undefined, `${lost}: no root without the whole history`);
      assert.equal(reported.length, before + 1, `${lost}: the missing committed record is reported`);
    }
  } finally {
    stop();
  }
});
