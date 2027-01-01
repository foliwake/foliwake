// Pages with closed blocks while much happens at once: many readers, a provider that hangs or throws, a right that ends
// during an answer, releases that change, and requests no browser sends. Nobody gets a version that is not theirs, and
// no provider can stop the server. Who gets which version at all: test/publish/reader-access.test.js.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import net from 'node:net';
import { after, test } from 'node:test';

import { MAX_WAITING_READERS, readerHolds } from '../../packages/origin/dist/reader-provider.js';
import { blobKey } from '../../dist/publish/records.js';
import { CLUB } from './closed-pages.js';
import { NEXT, SECRETS, clubSite, entryOf, preview, reviewed, write } from './club-site.js';
import { nodeOrigin } from './delivery-origins.js';
import { cleanupAll } from './helpers.js';
import { done } from './settings-listener.js';
import { clubProvider } from './test-readers.js';

after(cleanupAll);

const ADDRESSES = ['/quiz', '/quiz.plain.html'];
const member = { headers: { Cookie: 'sid=member-session' } };
const isFull = ({ text }) => SECRETS.some((secret) => text.includes(secret));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const session = (more) => ({
  kind: 'session',
  state: 'signed-in',
  rights: [CLUB],
  validUntil: Date.now() + 3_600_000,
  ...more,
});

async function liveClub(t) {
  const site = await clubSite(t);
  await write(site, {});
  return { ...site, release: await reviewed(site, await preview(site)) };
}

test('a provider whose own abort listeners throw stops neither the answer nor the process', async (t) => {
  const seen = [];
  const fail = (name) => {
    seen.push(name);
    throw new Error(name);
  };
  const removed = () => fail('removed');
  const provider = {
    read({ signal }) {
      signal.addEventListener('abort', () => fail('function'));
      signal.addEventListener('abort', { handleEvent: () => fail('object') }, { once: true });
      signal.addEventListener('abort', async () => fail('async'));
      signal.addEventListener('abort', removed);
      signal.removeEventListener('abort', removed);
      signal.onabort = removed;
      signal.onabort = () => fail('property');
      return new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
    },
  };
  const { ask, logged } = await nodeOrigin(t, (await liveClub(t)).store, { readers: provider });
  const answer = await ask('/quiz', member);
  assert.deepEqual([answer.status, isFull(answer)], [200, false]);
  await sleep(50);
  assert.deepEqual(seen.sort(), ['async', 'function', 'object', 'property']);
  assert.match(logged.join('\n'), /did not answer within 2000 ms/);
  assert.equal((await ask('/')).status, 200, 'the server goes on');
});

test('a right that ends while the body is read gives the public version', async (t) => {
  const site = await liveClub(t);
  const fullKey = blobKey((await entryOf(site)).full.body);
  const store = {
    ...site.store,
    async get(key) {
      if (key === fullKey) await sleep(400);
      return site.store.get(key);
    },
  };
  for (const address of ADDRESSES) {
    // A new listener: the body is in no cache.
    const readers = { read: async () => session({ validUntil: Date.now() + 200 }) };
    const { ask } = await nodeOrigin(t, store, { readers });
    const answer = await ask(address, member);
    assert.deepEqual([answer.status, isFull(answer)], [200, false], address);
    assert.match(answer.text, /Members see why/);
    assert.equal(answer.headers.get('cache-control'), 'private, no-store');
  }
});

test('above the limit of waiting requests a provider is not asked, and the log is told once', async () => {
  const answers = [];
  const provider = { read: () => new Promise((resolve) => answers.push(resolve)) };
  const askOf = (site) => readerHolds(provider, CLUB, { site, method: 'GET', url: '/quiz', headers: {} });
  const ask = () => askOf('club');
  const waiting = Array.from({ length: MAX_WAITING_READERS }, ask);
  const more = await Promise.all([ask(), ask(), ask()]);
  assert.equal(answers.length, MAX_WAITING_READERS);
  assert.ok(more.every(({ granted }) => !granted));
  assert.deepEqual(
    more.map(({ problem }) => problem !== null),
    [true, false, false],
  );
  assert.match(more[0].problem, /500 requests wait for the provider already/);
  const another = askOf('another');
  assert.equal(answers.length, MAX_WAITING_READERS + 1, 'another site of the same provider has a limit of its own');
  for (const resolve of answers.splice(0)) resolve(session());
  assert.equal((await another).granted, true);
  assert.ok(
    (await Promise.all(waiting)).every(({ granted }) => granted),
    'those that waited are answered',
  );
  const next = ask();
  answers[0](session());
  assert.equal((await next).granted, true);
});

test('many readers at once: each gets their own version, and nothing is kept for the next one', async (t) => {
  const provider = clubProvider();
  const readers = {
    async read(request) {
      await sleep(Number(request.headers['x-delay']));
      return provider.read(request);
    },
  };
  const { ask } = await nodeOrigin(t, (await liveClub(t)).store, { readers });
  const given = Array.from({ length: 150 }, async (_, n) => {
    const isMember = n % 3 === 0;
    const headers = { 'X-Delay': String((n * 37) % 60), ...(isMember ? member.headers : {}) };
    const answer = await ask(ADDRESSES[n % 2], { headers });
    assert.deepEqual([answer.status, isFull(answer)], [200, isMember]);
  });
  await Promise.all(given);
});

test('while releases change the guest always has the public version and the member the full one', async (t) => {
  const site = await liveClub(t);
  const { ask } = await nodeOrigin(t, site.store, { readers: clubProvider() });
  let isOver = false;
  let answers = 0;
  const readAs = async (reader) => {
    while (!isOver) {
      for (const address of ADDRESSES) {
        const answer = await ask(address, reader);
        assert.deepEqual([answer.status, isFull(answer)], [200, reader === member], address);
        assert.equal(answer.headers.get('cache-control'), 'private, no-store');
        answers += 1;
      }
    }
  };
  const reading = Promise.all([readAs({}), readAs(member), readAs({}), readAs(member)]);
  try {
    for (const text of [NEXT, `${NEXT} Again.`]) {
      await write(site, { text });
      await reviewed(site, await preview(site));
      done(await site.publisher.rollback({ to: site.release }));
    }
  } finally {
    isOver = true;
  }
  await reading;
  assert.ok(answers > 20, `${answers} answers`);
});

/** The whole answer to one request as it is written, with its head. */
function raw(port, head) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1', () => socket.write(`${head}Connection: close\r\n\r\n`));
    const chunks = [];
    socket.on('data', (chunk) => chunks.push(chunk));
    socket.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    socket.on('error', reject);
    socket.setTimeout(10_000, () => socket.destroy(new Error(`no answer to ${head}`)));
  });
}

test('no address, method or header of a guest opens a closed block', async (t) => {
  const site = await liveClub(t);
  const { port } = await nodeOrigin(t, site.store, { readers: clubProvider() });
  const body = (await entryOf(site)).full.body.replace('sha256:', '');
  const paths = [
    ...ADDRESSES,
    ...['/quiz/', '/QUIZ', '/%71uiz', '/quiz%2eplain.html', '/quiz.md', '/./quiz', '//quiz', '/quiz;x=1', '/quiz%00'],
    ...['/quiz?version=full', '/quiz.plain.html?version=full', 'http://www.example.com/quiz'],
    ...[`/blobs/sha256/${body}`, `/media/${body}`, `/media/${body}.html`, '/refs/live.json'],
  ];
  const headers = [
    '',
    'Range: bytes=0-99999\r\n',
    'If-None-Match: *\r\n',
    'Cookie: sid=\r\nCookie: sid=nobody\r\n',
    'Authorization: Bearer member-session\r\n',
    'X-Cookie: sid=member-session\r\nX-Forwarded-Host: preview.localhost\r\n',
  ];
  for (const method of ['GET', 'HEAD', 'POST', 'OPTIONS']) {
    for (const path of paths) {
      for (const header of headers) {
        const text = await raw(port, `${method} ${path} HTTP/1.1\r\nHost: www.example.com\r\n${header}`);
        const label = `${method} ${path} ${header}`;
        assert.match(text, /^HTTP\/1\.1 \d{3} /, label);
        assert.ok(!isFull({ text }), label);
        assert.doesNotMatch(text, /^HTTP\/1\.1 304 /, label);
        if (text.includes('Members see why')) {
          assert.match(text, /\r\ncache-control: private, no-store\r\n/i, label);
          assert.doesNotMatch(text, /\r\n(?:etag|cache-tag|cdn-cache-control|last-modified):/i, label);
        }
      }
    }
  }
});
