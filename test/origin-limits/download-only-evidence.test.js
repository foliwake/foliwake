// Who is sent a file that is only downloaded (docs/contracts/media-catalog.md §8.1). Public HTTP and the read broker:
// by the committed live history. Protected preview and branch hosts: by the committed history of the preview. A file
// nobody published is sent by none of them. The broker proves it for each of its operations that stream or tell facts,
// over a store of one site as over any other, before it asks the store for the file; it never reads one whole.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { ReadRefused, createReadBroker } from '@foliwake/origin/read-broker';
import { WORKER_READ_LIMITS, startOrigin } from '@foliwake/origin/server';
import { createMemoryStore } from '@foliwake/versioned-repository/store';

import { RESPONDERS } from '../helpers/download-responders.js';
import { request } from '../helpers/ranges-only-site.js';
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

const NOBODYS = ELSEWHERE.uploaded.key;

const brokerOver = (store, limits) => createReadBroker({ store, site: 'files', verifyToken: async () => true, limits });

/** The operations that answer a listed file, each as what it answers it with. */
const OPERATIONS = {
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

  test('a whole read is refused before anything is read, whether live lists the file or not', async () => {
    const memory = await downloadStore();
    const reads = [];
    const store = { ...memory };
    for (const operation of ['get', 'head', 'getStream', 'readBounded']) {
      store[operation] = (key, ...rest) => {
        reads.push(`${operation} ${key}`);
        return memory[operation](key, ...rest);
      };
    }
    for (const limits of [null, WORKER_READ_LIMITS]) {
      for (const reading of [store, { get: store.get }]) {
        for (const { key } of [PUBLISHED.html, ELSEWHERE.uploaded]) {
          for (const grant of GRANTS) {
            await assert.rejects(brokerOver(reading, limits).read(key, grant), (error) => {
              assert.ok(error instanceof ReadRefused);
              return /a download is streamed, never read whole/.test(error.message);
            });
          }
        }
      }
    }
    assert.deepEqual(reads, []);
  });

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

/** Downloads that a release lists beside others, none of them stored. */
const manyDownloads = (count) =>
  Array.from({ length: count }, (_, n) => `media/${n.toString(16).padStart(64, '0')}.fwdl`);

/** A live history of `length` releases: what the first one alone lists, and what the `newest` one does. */
async function longHistory(length, newest = [], first = [PUBLISHED.html.key]) {
  const store = createMemoryStore();
  const { key, bytes } = PUBLISHED.html;
  const releases = Array.from({ length }, (_, n) => (n === 0 ? first : []));
  releases[length - 1] = [...releases[length - 1], ...newest];
  await putRecords(store, chainRecords('', 'refs/live.json', releases));
  await store.putCreateOnly(key, bytes);
  return store;
}

/** What each of `count` requests for the key's facts gets: `ok`, `unproved` or `refused`. */
async function answersOf(broker, key, count) {
  const answers = [];
  for (let n = 0; n < count; n += 1) {
    const answer = await broker.headAsset(key).then(
      ({ status }) => status,
      (error) => (error instanceof ReadRefused ? 'refused' : 'unproved'),
    );
    answers.push(answer);
  }
  return answers;
}

/** `store` with the content releases read of it counted. */
function countedReleases(store) {
  const reads = [];
  const get = (key, ...rest) => {
    if (key.startsWith('content-releases/')) reads.push(key);
    return store.get(key, ...rest);
  };
  // Without the store's own bounded read: that one does not pass by `get`.
  return { reads, store: { ...store, get, readBounded: undefined, getStream: undefined } };
}

describe('a history longer than the broker walks in one read', T, () => {
  const limits = { ...WORKER_READ_LIMITS, maxHistoryReleases: 4 };
  const { key } = PUBLISHED.html;

  test('is unproved, not a no, until the reads after it have walked the rest', async () => {
    const broker = brokerOver(await longHistory(10), limits);
    await assert.rejects(broker.headAsset(key), /unproved/);
    await assert.rejects(broker.readStream(key, null), /unproved/);
    assert.equal((await broker.headAsset(key)).status, 'ok');
    assert.equal((await broker.openAsset(key)).status, 'ok', 'and is remembered');
  });

  // More than the evidence of a Worker holds (4 MiB of 180 bytes a key), so what a walk learns is dropped each time.
  const OVER_BUDGET = manyDownloads(23_400);
  const NEWEST = { 'nothing else': [], 'more downloads than the evidence holds': OVER_BUDGET };
  for (const [what, newest] of Object.entries(NEWEST)) {
    test(`with the limits of a Worker, 101 and 250 releases, the newest listing ${what}`, async () => {
      for (const [length, expected] of [
        [101, ['unproved', 'ok', 'ok']],
        [250, ['unproved', 'unproved', 'ok', 'ok']],
      ]) {
        const broker = brokerOver(await longHistory(length, newest), WORKER_READ_LIMITS);
        assert.deepEqual(await answersOf(broker, key, expected.length), expected, `${length} releases`);
        const absent = expected.slice(0, -1).map((answer) => (answer === 'ok' ? 'refused' : answer));
        const unlisted = await answersOf(
          brokerOver(await longHistory(length, newest), WORKER_READ_LIMITS),
          NOBODYS,
          absent.length,
        );
        assert.deepEqual(unlisted, absent, `${length} releases, a file that none lists`);
      }
    });
  }

  test('an origin over the broker, as on a Worker: each walks for itself, and the file is sent in the end', async () => {
    const image = PUBLISHED.html.key.replace('.fwdl', '.jpg');
    for (const newest of [[], OVER_BUDGET]) {
      const store = await longHistory(101, newest, [key, image]);
      await store.putCreateOnly(image, PUBLISHED.html.bytes);
      for (const [asked, expected] of [
        [image, [503, 200, 200]],
        [key, [503, 503, 200, 200]],
      ]) {
        const broker = brokerOver(store, WORKER_READ_LIMITS);
        const assetStreams = { head: broker.headAsset, open: broker.openAsset };
        const options = { store, assetStreams, readLimits: WORKER_READ_LIMITS, channel: 'live', log() {} };
        const server = await startOrigin({ port: 0, ...options });
        try {
          const statuses = [];
          for (const _ of expected) statuses.push((await request(server.address().port, `/${asked}`)).status);
          assert.deepEqual(statuses, expected, `${asked}, beside ${newest.length} others`);
        } finally {
          await new Promise((resolve) => server.close(resolve));
        }
      }
    }
  });

  test('requests for other files between them do not put a walk back', async () => {
    const broker = brokerOver(await longHistory(10, manyDownloads(5)), { ...limits, evidenceBytes: 1 });
    const answers = [];
    for (let round = 0; round < 3; round += 1) {
      answers.push(...(await answersOf(broker, key, 1)), ...(await answersOf(broker, NOBODYS, 1)));
    }
    assert.deepEqual(answers, ['unproved', 'unproved', 'unproved', 'unproved', 'ok', 'refused']);
  });

  test('a file once proved costs one release more than the newest, with no evidence kept', async () => {
    const { reads, store } = countedReleases(await longHistory(10));
    const broker = createReadBroker({
      store: { ...store, head: async () => ({ status: 'ok' }) },
      site: 'files',
      verifyToken: async () => true,
      limits: { ...limits, evidenceBytes: 1, recordCacheBytes: 1 },
    });
    assert.deepEqual(await answersOf(broker, key, 3), ['unproved', 'unproved', 'ok']);
    reads.length = 0;
    assert.deepEqual(await answersOf(broker, key, 1), ['ok']);
    assert.ok(reads.length <= 2, reads.join());
  });

  test('a publication between two reads: its release is read, those checked before are not', async () => {
    const memory = await longHistory(10);
    await memory.putCreateOnly(NOBODYS, ELSEWHERE.uploaded.bytes);
    const broker = brokerOver(memory, { ...limits, evidenceBytes: 1 });
    assert.deepEqual(await answersOf(broker, key, 1), ['unproved']);
    const next = `sr_${'9'.repeat(32)}`;
    const content = `cr_${'9'.repeat(32)}`;
    await putRecords(memory, {
      [`site-releases/${next}.json`]: { content_release: content, parent: `sr_${'9'.padStart(32, '0')}` },
      [`content-releases/${content}.json`]: { entries: { '/': { media: [NOBODYS] } } },
    });
    const { token } = await memory.get('refs/live.json');
    const ref = Buffer.from(JSON.stringify({ site_release: next, generation: 11 }));
    assert.equal((await memory.putIfMatch('refs/live.json', ref, token)).status, 'ok');
    assert.deepEqual(await answersOf(broker, NOBODYS, 1), ['ok'], 'the new release is looked at first');
    assert.deepEqual(await answersOf(broker, key, 2), ['unproved', 'ok']);
  });

  test('evidence over its budget is dropped and proved again', async () => {
    const broker = brokerOver(await longHistory(3), { ...limits, evidenceBytes: 1 });
    for (let attempt = 0; attempt < 3; attempt += 1) {
      assert.equal((await broker.headAsset(key)).status, 'ok');
      await assert.rejects(broker.headAsset(NOBODYS), ReadRefused);
    }
  });
});
