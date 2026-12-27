// Who is sent a file that is only downloaded (docs/contracts/media-catalog.md §8.1). Public HTTP and the read broker:
// by the committed live history. Protected preview and branch hosts: by the committed history of the preview. A file
// nobody published is sent by none of them. The broker proves it for each of its four operations, over a store of one
// site as over any other, before it asks the store for the file.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { ReadRefused, createReadBroker } from '@foliwake/origin/read-broker';
import { WORKER_READ_LIMITS } from '@foliwake/origin/server';
import { createMemoryStore } from '@foliwake/versioned-repository/store';

import { RESPONDERS } from '../helpers/download-responders.js';
import {
  ELSEWHERE,
  PUBLISHED,
  assertNotSent,
  assertPolicy,
  chainRecords,
  downloadStore,
  putRecords,
  watchedDownloads,
} from '../helpers/download-site.js';

const T = { timeout: 120_000 };
const LISTED_BY_LIVE = { published: PUBLISHED.html, 'an earlier live release': ELSEWHERE.liveBefore };
const LISTED_BY_PREVIEW = {
  published: PUBLISHED.html,
  'the current preview': ELSEWHERE.preview,
  'an earlier preview': ELSEWHERE.previewBefore,
};
const NOT_ON_LIVE = { ...ELSEWHERE };
delete NOT_ON_LIVE.liveBefore;
const NOT_ON_PREVIEW = { 'only an earlier live release': ELSEWHERE.liveBefore, 'an upload': ELSEWHERE.uploaded };

const HOSTS = {
  'the live listener': { sent: LISTED_BY_LIVE, refused: NOT_ON_LIVE },
  'the Worker over its read broker': { sent: LISTED_BY_LIVE, refused: NOT_ON_LIVE },
  'the preview listener': { sent: LISTED_BY_PREVIEW, refused: NOT_ON_PREVIEW },
  'a branch host': { sent: LISTED_BY_PREVIEW, refused: NOT_ON_PREVIEW },
};

for (const [name, { sent, refused }] of Object.entries(HOSTS)) {
  describe(name, T, () => {
    let responder;
    before(async () => {
      responder = await RESPONDERS[name]();
    });
    after(() => responder?.close());

    test('sends what its own committed history lists', async () => {
      for (const [where, file] of Object.entries(sent)) {
        const answer = await responder.ask(file.path);
        assert.equal(answer.status, 200, where);
        assertPolicy(answer, where);
        assert.ok(answer.body.equals(file.bytes), where);
      }
    });

    test('answers 404 no-store for any other, and does not read it', async () => {
      for (const [where, file] of Object.entries(refused)) {
        const before = responder.reads.length;
        for (const options of [{}, { method: 'HEAD' }, { headers: { Range: 'bytes=0-9' } }]) {
          const answer = await responder.ask(file.path, options);
          assert.equal(answer.status, 404, where);
          assert.match(answer.headers['cache-control'], /no-store/, where);
          assertNotSent(answer, file.bytes, where);
        }
        assert.deepEqual(responder.reads.slice(before), [], where);
      }
    });
  });
}

const brokerOver = (store, limits) =>
  createReadBroker({ store, site: 'files', verifyToken: async () => true, limits });

/** The four operations, each as what it answers a listed file with. */
const OPERATIONS = {
  read: (broker, key, grant) => broker.read(key, grant),
  readStream: async (broker, key, grant) => {
    const answer = await broker.readStream(key, grant);
    if (answer.status === 'refused') throw new ReadRefused(answer.why);
    return answer;
  },
  headAsset: (broker, key) => broker.headAsset(key),
  openAsset: (broker, key) => broker.openAsset(key),
  'openAsset by range': (broker, key) => broker.openAsset(key, 'bytes=0-9'),
};
const GRANTS = [null, { path: '/', token: null }, { path: '/', token: 'any' }];

describe('the read broker', T, () => {
  for (const limits of [null, WORKER_READ_LIMITS]) {
    const which = limits ? 'with the limits of a Worker' : 'without limits';

    test(`${which}: every operation answers what live lists`, async () => {
      for (const [where, file] of Object.entries(LISTED_BY_LIVE)) {
        for (const [operation, ask] of Object.entries(OPERATIONS)) {
          const broker = brokerOver(await downloadStore(), limits);
          assert.equal((await ask(broker, file.key, null)).status, 'ok', `${operation} ${where}`);
        }
      }
    });

    test(`${which}: every operation refuses any other, whatever the caller holds, and does not read it`, async () => {
      const { reads, store } = watchedDownloads(await downloadStore());
      const broker = brokerOver(store, limits);
      for (const [where, file] of Object.entries(NOT_ON_LIVE)) {
        for (const [operation, ask] of Object.entries(OPERATIONS)) {
          for (const grant of GRANTS) {
            await assert.rejects(ask(broker, file.key, grant), ReadRefused, `${operation} ${where}`);
          }
        }
        assert.deepEqual(await broker.readStream(file.key, null), { status: 'refused', why: 'key' }, where);
      }
      assert.deepEqual(reads, []);
    });
  }

  test('other media of a store of one site are answered by their shape, as before', async () => {
    const store = await downloadStore();
    const key = ELSEWHERE.uploaded.key.replace('.fwdl', '.mp3');
    await store.putCreateOnly(key, ELSEWHERE.uploaded.bytes);
    assert.equal((await brokerOver(store, null).headAsset(key)).status, 'ok');
  });

  test('a file refused before a publication is answered after it: a no is never kept', async () => {
    const store = await downloadStore();
    const broker = brokerOver(store, WORKER_READ_LIMITS);
    const { key } = ELSEWHERE.uploaded;
    await assert.rejects(broker.headAsset(key), ReadRefused);
    const release = { content_release: `cr_${'9'.repeat(32)}`, parent: `sr_${'1'.padStart(32, '0')}` };
    await putRecords(store, {
      [`site-releases/sr_${'9'.repeat(32)}.json`]: release,
      [`content-releases/${release.content_release}.json`]: { entries: { '/': { media: [key] } } },
    });
    const { token } = await store.get('refs/live.json');
    const next = Buffer.from(JSON.stringify({ site_release: `sr_${'9'.repeat(32)}`, generation: 3 }));
    assert.equal((await store.putIfMatch('refs/live.json', next, token)).status, 'ok');
    assert.equal((await broker.headAsset(key)).status, 'ok');
  });

  test('a site that was never published: refused, not an outage', async () => {
    const answer = await brokerOver(createMemoryStore(), null).readStream(PUBLISHED.html.key, null);
    assert.deepEqual(answer, { status: 'refused', why: 'key' });
  });
});

/** A live history of `length` releases whose first one alone lists the file. */
async function longHistory(length) {
  const store = createMemoryStore();
  const { key, bytes } = PUBLISHED.html;
  const releases = Array.from({ length }, (_, n) => (n === 0 ? [key] : []));
  await putRecords(store, chainRecords('', 'refs/live.json', releases));
  await store.putCreateOnly(key, bytes);
  return store;
}

describe('a history longer than the broker walks in one read', T, () => {
  const limits = { ...WORKER_READ_LIMITS, maxHistoryReleases: 4 };

  test('is unproved, not a no, until the reads after it have walked the rest', async () => {
    const broker = brokerOver(await longHistory(10), limits);
    const { key } = PUBLISHED.html;
    await assert.rejects(broker.headAsset(key), /unproved/);
    await assert.rejects(broker.readStream(key, null), /unproved/);
    assert.equal((await broker.headAsset(key)).status, 'ok');
    assert.equal((await broker.openAsset(key)).status, 'ok', 'and is remembered');
  });

  test('evidence over its budget is dropped and proved again', async () => {
    const broker = brokerOver(await longHistory(3), { ...limits, evidenceBytes: 1 });
    for (let attempt = 0; attempt < 3; attempt += 1) {
      assert.equal((await broker.headAsset(PUBLISHED.html.key)).status, 'ok');
      await assert.rejects(broker.headAsset(ELSEWHERE.uploaded.key), ReadRefused);
    }
  });
});
