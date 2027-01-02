// What a page answers to a signed grant: the full version, the only version, or a refusal, and never the public version
// in its place. Each answer is compared whole. The check of a grant alone: test/publish/reader-grant.test.js.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import net from 'node:net';
import { after, mock, test } from 'node:test';

import { createReaderGrantVerifier, createSitesOrigin } from '@foliwake/origin/server';
import { createServiceTokenVerifier } from '@foliwake/origin/service-token';
import { REFUSAL_LOG_INTERVAL_MS } from '../../packages/origin/dist/grant-refusals.js';
import { createBranchManager } from '../../dist/branches/index.js';
import { blobKey } from '../../dist/publish/records.js';
import {
  GRANT,
  ISSUER,
  PUBLIC_KEYS,
  RESULT,
  audienceOf,
  forgedHeads,
  grantFor,
  nowSeconds,
  serviceTokenFor,
  tampered,
} from '../helpers/grant-fixture.js';
import { CLUB, GOLD, preparedCode, siteYaml } from './closed-pages.js';
import { NEXT, SECRETS, clubSite, entryOf, preview, reviewed, write } from './club-site.js';
import { keepingCache, nodeOrigin, request } from './delivery-origins.js';
import { cleanupAll, dbIn, git } from './helpers.js';
import { done } from './settings-listener.js';
import { clubProvider, releaseOnCode } from './test-readers.js';

after(cleanupAll);

const QUIZ = ['/quiz', '/quiz.plain.html'];
const ORDINARY = ['/', '/index.plain.html'];
const SITEMAP = 'sitemap: true\n';
const member = { Cookie: 'sid=member-session' };
const verifier = () => createReaderGrantVerifier({ issuer: ISSUER, keys: PUBLIC_KEYS });
const isFull = ({ text }) => SECRETS.some((secret) => text.includes(secret));
const withGrant = (grant, more = {}) => ({ headers: { [GRANT]: grant, ...more } });

/** The club's site with the quiz page live, and a live listener with its provider and the keys of its app. */
async function openClub(t) {
  const site = await clubSite(t);
  await write(site, {});
  const release = await reviewed(site, await preview(site));
  const provider = clubProvider();
  const options = { readers: provider, readerGrants: verifier() };
  return { ...site, release, provider, ...(await nodeOrigin(t, site.store, options)) };
}

const headersOf = ({ headers }) => Object.fromEntries([...headers].filter(([name]) => name !== 'date'));

/** The whole refusal: nothing in it but its one word tells why. */
function assertRefused(answer, result, label) {
  assert.deepEqual([answer.status, answer.text], [403, 'Forbidden\n'], label);
  const { connection: _connection, 'keep-alive': _alive, ...headers } = headersOf(answer);
  const expected = {
    'cache-control': 'private, no-store',
    'content-length': '10',
    'content-type': 'text/plain; charset=utf-8',
    'x-content-type-options': 'nosniff',
    [RESULT]: result,
  };
  assert.deepEqual(headers, expected, label);
}

function assertGranted(answer, result, label) {
  assert.deepEqual([answer.status, answer.headers.get(RESULT)], [200, result], label);
  assert.equal(answer.headers.get('cache-control'), 'private, no-store', label);
  for (const name of ['etag', 'cache-tag', 'cdn-cache-control']) assert.equal(answer.headers.get(name), null, label);
}

test('a grant opens the page it names, and says `single` on a page that everybody gets', async (t) => {
  const { ask, provider, logged } = await openClub(t);
  for (const address of [...QUIZ, ...ORDINARY]) {
    const answer = await ask(address, withGrant(await grantFor(address)));
    const isClosed = QUIZ.includes(address);
    assertGranted(answer, isClosed ? 'full' : 'single', address);
    assert.equal(isFull(answer), isClosed, address);
    assert.doesNotMatch(answer.text, /Members see why/, address);
    const queried = await ask(`${address}?from=app`, withGrant(await grantFor(address)));
    assert.equal(queried.text, answer.text, 'the query is not part of the path');
    if (!isClosed) assert.equal((await ask(address)).text, answer.text, 'the one version is the public one');
  }
  assert.deepEqual([provider.calls, logged], [[], []], 'the provider is not asked, and a yes is not logged');
});

test('the member with a session and the app with a grant get the same bytes', async (t) => {
  const { ask } = await openClub(t);
  for (const address of QUIZ) {
    const bySession = await ask(address, { headers: member });
    const byGrant = await ask(address, withGrant(await grantFor(address)));
    assert.equal(byGrant.text, bySession.text);
    const { [RESULT]: _result, ...headers } = headersOf(byGrant);
    assert.deepEqual(headers, headersOf(bySession));
  }
});

test('HEAD has the headers of GET, for every answer to a grant', async (t) => {
  const { ask } = await openClub(t);
  const grants = [
    ['/quiz', {}],
    ['/quiz.plain.html', {}],
    ['/', {}],
    ['/quiz', { right: GOLD }],
    ['/quiz', { aud: 'nobody' }],
  ];
  for (const [address, claims] of grants) {
    const options = withGrant(await grantFor(address, claims));
    const got = await ask(address, options);
    const head = await ask(address, { ...options, method: 'HEAD' });
    assert.deepEqual([head.status, head.text, headersOf(head)], [got.status, '', headersOf(got)], address);
  }
});

test('an answer to a grant is never 304', async (t) => {
  const { ask } = await openClub(t);
  const etag = (await ask('/')).headers.get('etag');
  for (const address of [...QUIZ, ...ORDINARY]) {
    for (const condition of ['*', etag]) {
      const more = { 'If-None-Match': condition, 'If-Modified-Since': new Date().toUTCString() };
      const answer = await ask(address, withGrant(await grantFor(address), more));
      assertGranted(answer, QUIZ.includes(address) ? 'full' : 'single', address);
      assertRefused(await ask(address, withGrant('junk', more)), 'refused', address);
    }
  }
});

test('a grant that is not valid here is 403 on every page, for a member with a session too', async (t) => {
  const { ask, provider, logged } = await openClub(t);
  for (const address of [...QUIZ, ...ORDINARY]) {
    const now = nowSeconds();
    const refused = {
      ...(await forgedHeads(address)),
      'a changed signature': tampered(await grantFor(address)),
      'over for ten seconds': await grantFor(address, { iat: now - 70, exp: now - 10 }),
      'still to come': await grantFor(address, { iat: now + 30, exp: now + 90 }),
      'ten minutes long': await grantFor(address, { exp: now + 600 }),
      'without an end': await grantFor(address, { exp: undefined }),
      'without a beginning': await grantFor(address, { iat: undefined }),
      'of another app': await grantFor(address, { iss: 'another-app' }),
      'for another site': await grantFor(address, { site: 'another-site' }),
      'for a preview': await grantFor(address, { aud: 'reader:preview:local' }),
      'a service token': await serviceTokenFor(address),
      'a service token that names a right': await serviceTokenFor(address, { right: CLUB }),
      'for two audiences': await grantFor(address, { aud: [audienceOf('local'), 'site:local'] }),
      'without a right': await grantFor(address, { right: undefined }),
      'what a visitor types': CLUB,
      'an empty header': '',
    };
    for (const [name, grant] of Object.entries(refused)) {
      for (const cookie of [{}, member]) {
        assertRefused(await ask(address, withGrant(grant, cookie)), 'refused', `${address}: ${name}`);
      }
      assert.ok(grant === '' || !logged.join('\n').includes(grant), name);
    }
  }
  assert.deepEqual(provider.calls, []);
});

test('a grant for one address is refused at every other one', async (t) => {
  const { ask } = await openClub(t);
  const addresses = [...QUIZ, ...ORDINARY];
  for (const granted of addresses) {
    const grant = await grantFor(granted);
    for (const asked of addresses.filter((address) => address !== granted)) {
      assertRefused(await ask(asked, withGrant(grant)), 'refused', `${granted} at ${asked}`);
    }
  }
});

test('the right of the page that is live now decides, after a publication, a new right and a rollback', async (t) => {
  const site = await openClub(t);
  const given = async (right) => {
    const ofAddress = async (address) => site.ask(address, withGrant(await grantFor(address, { right })));
    return Promise.all(QUIZ.map(ofAddress));
  };
  const opens = async (right, text) => {
    for (const answer of await given(right)) {
      assertGranted(answer, 'full', right);
      assert.ok(answer.text.includes(text), text);
    }
  };
  const isOther = async (right) => {
    for (const answer of await given(right)) assertRefused(answer, 'other-right', right);
  };
  await opens(CLUB, 'SecretOne');
  await isOther(GOLD);
  await write(site, { text: NEXT });
  await reviewed(site, await preview(site));
  await opens(CLUB, 'SecretTwo');

  const codeRelease = await preparedCode(site, siteYaml(GOLD, SITEMAP));
  await write(site, { right: GOLD });
  const prepared = done(await site.publisher.prepareMigration({ codeRelease })).siteRelease;
  done(await site.publisher.commitMigration({ preview: prepared }));
  await opens(GOLD, 'SecretOne');
  await isOther(CLUB);

  done(await site.publisher.rollback({ to: site.release }));
  await opens(CLUB, 'SecretOne');
  await isOther(GOLD);
  assert.match(site.logged.join('\n'), /^\[origin\] \/quiz: grant refused, the page is closed by another right$/);
});

test('a page whose last closed block is gone says `single`', async (t) => {
  const site = await openClub(t);
  await write(site, { right: null });
  await reviewed(site, await preview(site));
  for (const address of QUIZ) {
    assertGranted(await site.ask(address, withGrant(await grantFor(address))), 'single', address);
  }
});

test('other answers stay as they are, without a word about the grant', async (t) => {
  const { ask } = await openClub(t);
  for (const address of ['/nowhere', '/nowhere.plain.html', '/quizzes.json', '/sitemap.xml', '/quiz.md', '/quiz/']) {
    const plain = await ask(address);
    for (const grant of [await grantFor(address), 'junk']) {
      const answer = await ask(address, withGrant(grant));
      assert.deepEqual([answer.status, answer.text, headersOf(answer)], [plain.status, plain.text, headersOf(plain)]);
      assert.equal(answer.headers.get(RESULT), null, address);
    }
  }
});

test('a full body that is missing or damaged is 503, never the public page', async (t) => {
  const site = await openClub(t);
  const fullKey = blobKey((await entryOf(site)).full.body);
  const damage = {
    missing: async () => ({ status: 'missing' }),
    damaged: async (key) => ({ ...(await site.store.get(key)), body: Buffer.from('<p>SecretOne, and more</p>') }),
  };
  for (const [name, broken] of Object.entries(damage)) {
    const store = { ...site.store, get: (key) => (key === fullKey ? broken(key) : site.store.get(key)) };
    const { ask } = await nodeOrigin(t, store, { readerGrants: verifier() });
    for (const address of QUIZ) {
      const answer = await ask(address, withGrant(await grantFor(address)));
      assert.deepEqual([answer.status, answer.headers.get(RESULT), isFull(answer)], [503, null, false], name);
      assert.equal(answer.headers.get('cache-control'), 'no-store');
    }
  }
});

test('live code that does not declare the right of the page is 503 for a grant', async (t) => {
  const site = await openClub(t);
  await releaseOnCode(site.store, await preparedCode(site, siteYaml(GOLD, SITEMAP)), 'live');
  for (const address of QUIZ) {
    const answer = await site.ask(address, withGrant(await grantFor(address)));
    assert.deepEqual([answer.status, answer.headers.get(RESULT), isFull(answer)], [503, null, false], address);
    const gold = await site.ask(address, withGrant(await grantFor(address, { right: GOLD })));
    assertRefused(gold, 'other-right', address);
  }
  assert.match(site.logged.join('\n'), /503 for \/quiz: code cd_\w+ does not declare the right of the closed blocks/);
});

// The release has no access.yaml, so with access control every path is closed.
test('the door and the version: a service token opens the path, a grant the closed blocks, neither the other', async (t) => {
  const site = await clubSite(t);
  await write(site, {});
  await reviewed(site, await preview(site));
  const verifyToken = createServiceTokenVerifier({ issuer: ISSUER, keys: PUBLIC_KEYS });
  const { ask } = await nodeOrigin(t, site.store, { access: { verifyToken }, readerGrants: verifier() });
  for (const address of QUIZ) {
    const token = await serviceTokenFor(address);
    const grant = await grantFor(address);
    const read = (bearer, granted) => {
      const door = bearer === null ? {} : { Authorization: `Bearer ${bearer}` };
      return ask(address, { headers: { ...door, ...(granted === null ? {} : { [GRANT]: granted }) } });
    };
    const both = await read(token, grant);
    assertGranted(both, 'full', address);
    assert.ok(isFull(both));
    const doorOnly = await read(token, null);
    assert.deepEqual([doorOnly.status, doorOnly.headers.get(RESULT), isFull(doorOnly)], [200, null, false]);
    assertRefusedBehindDoor(await read(token, token));
    for (const bearer of [null, grant]) {
      for (const granted of [grant, token, null]) {
        const answer = await read(bearer, granted);
        assert.deepEqual([answer.status, answer.headers.get(RESULT)], [401, null], address);
      }
    }
  }
});

/** A closed door adds `noindex` to each answer behind it. */
function assertRefusedBehindDoor(answer) {
  assert.equal(answer.headers.get('x-robots-tag'), 'noindex');
  answer.headers.delete('x-robots-tag');
  assertRefused(answer, 'refused');
}

/** Two sites of one listener with the same key, on both channels. */
async function twoSites(t, { store }) {
  const grants = verifier();
  const password = 'preview-password-of-the-tests-0123456789';
  const siteOf = (id) => {
    const hosts = { liveHosts: [`${id}.example.com`], previewBaseHost: `${id}.preview.example.com` };
    return { id, store, ...hosts, readerGrants: grants };
  };
  const sites = [siteOf('club'), siteOf('other')];
  const ports = {};
  for (const channel of ['live', 'preview']) {
    const ofChannel = sites.map((site) => ({ ...site, authToken: channel === 'preview' ? password : null }));
    const server = createSitesOrigin({ channel, sites: ofChannel, log() {} });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise((resolve) => server.close(resolve)));
    ports[channel] = server.address().port;
  }
  const basic = `Basic ${Buffer.from(`preview:${password}`).toString('base64')}`;
  return { ports, basic };
}

test('two sites with the same key: a grant works on the site it names', async (t) => {
  const { ports } = await twoSites(t, await openClub(t));
  for (const address of QUIZ) {
    for (const granted of ['club', 'other']) {
      const grant = await grantFor(address, { site: granted });
      for (const asked of ['club', 'other']) {
        const headers = { Host: `${asked}.example.com`, [GRANT]: grant };
        const answer = await request(ports.live, address, { headers });
        assert.equal(answer.headers.get('x-foliwake-site'), asked);
        answer.headers.delete('x-foliwake-site');
        if (granted === asked) assertGranted(answer, 'full', asked);
        else assertRefused(answer, 'refused', `${granted} at ${asked}`);
      }
    }
  }
});

/** Gives the site a branch `feature`, whose code is the live code. */
async function withBranch(t, site) {
  const branches = await createBranchManager({
    store: site.store,
    dbPath: dbIn(site.ws),
    defaultBranch: 'main',
    settingsDelivery: async () => null,
  });
  t.after(() => branches.close());
  const sourceRevision = `git:${git(site.ws, 'rev-parse', 'HEAD')}`;
  const selection = { branch: 'feature', codeRelease: site.codeRelease, sourceRevision, requestedBy: 'test' };
  done(await branches.select(selection));
  return site;
}

test('a preview does not look at a grant: its password decides, on its branch hosts too', async (t) => {
  const { ports, basic } = await twoSites(t, await withBranch(t, await openClub(t)));
  for (const Host of ['club.preview.example.com', 'feature.club.preview.example.com']) {
    for (const address of QUIZ) {
      const audiences = [audienceOf('club'), 'reader:preview:club'];
      const grants = [...(await Promise.all(audiences.map((aud) => grantFor(address, { aud })))), 'junk', ''];
      for (const door of [{}, { Authorization: basic }]) {
        const plain = await request(ports.preview, address, { headers: { Host, ...door } });
        const isAuthor = door.Authorization !== undefined;
        assert.deepEqual([plain.status, isFull(plain)], [isAuthor ? 200 : 401, isAuthor], `${Host}${address}`);
        for (const grant of grants) {
          const answer = await request(ports.preview, address, { headers: { Host, ...door, [GRANT]: grant } });
          assert.deepEqual([answer.status, answer.text], [plain.status, plain.text], `${Host}${address}`);
          assert.deepEqual(headersOf(answer), headersOf(plain));
          assert.equal(answer.headers.get(RESULT), null);
        }
      }
    }
  }
});

test('keys for grants are refused for a preview listener and beside a cache that every reader shares', async (t) => {
  const { store } = await clubSite(t);
  const readerGrants = verifier();
  const shared = { responseCache: keepingCache(), readerGrants };
  await assert.rejects(nodeOrigin(t, store, shared), /readerGrants and responseCache exclude each other/);
  const sites = [{ id: 'club', store, liveHosts: ['club.example.com'], ...shared }];
  assert.throws(() => createSitesOrigin({ sites }), /readerGrants and responseCache exclude each other/);
  const previewed = { channel: 'preview', liveUrl: null, readerGrants };
  await assert.rejects(nodeOrigin(t, store, previewed), /only supported for the live/);
});

test('a listener with a shared cache has no keys: its answer to a grant never claims to be the full one', async (t) => {
  const site = await clubSite(t, siteYaml(null, SITEMAP));
  const { ask } = await nodeOrigin(t, site.store, { responseCache: keepingCache() });
  for (let asked = 0; asked < 2; asked += 1) {
    const answer = await ask('/', withGrant(await grantFor('/')));
    assert.deepEqual([answer.status, answer.headers.get(RESULT)], [200, null]);
  }
});

test('a site without keys: the header changes no answer and no read, and keys change none without the header', async (t) => {
  const site = await openClub(t);
  const answersOf = async (options, headersFor) => {
    const { ask } = await nodeOrigin(t, site.store, options);
    const first = site.store.log.length;
    const given = [];
    for (const address of [...QUIZ, ...ORDINARY, '/quizzes.json', '/sitemap.xml', '/nowhere']) {
      for (const method of ['GET', 'HEAD']) {
        const answer = await ask(address, { method, headers: await headersFor(address) });
        given.push([
          address,
          method,
          answer.status,
          [...answer.headers].filter(([name]) => name !== 'date'),
          answer.text,
        ]);
      }
    }
    const etag = (await ask('/')).headers.get('etag');
    given.push((await ask('/', { headers: { 'If-None-Match': etag } })).status);
    return { given, reads: site.store.log.slice(first) };
  };
  const none = async () => ({});
  const asToday = await answersOf({}, none);
  assert.ok(asToday.reads.length > 5, 'the store tells its reads');
  assert.equal(asToday.given.at(-1), 304);
  assert.deepEqual(await answersOf({}, async (address) => ({ [GRANT]: await grantFor(address) })), asToday);
  assert.deepEqual(await answersOf({}, async () => ({ [GRANT]: 'junk' })), asToday);
  assert.deepEqual(await answersOf({ readerGrants: verifier() }, none), asToday);
});

/** The head of the answer to a request that is written by hand. */
function rawStatus(port, lines) {
  return new Promise((resolve, reject) => {
    const head = ['GET /quiz HTTP/1.1', 'Host: www.example.com', ...lines, 'Connection: close', '', ''].join('\r\n');
    const socket = net.connect(port, '127.0.0.1', () => socket.write(head));
    const chunks = [];
    socket.on('data', (chunk) => chunks.push(chunk));
    socket.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    socket.on('error', reject);
    socket.setTimeout(10_000, () => socket.destroy(new Error('no answer')));
  });
}

test('the header twice, empty or too long is refused before any signature is checked', async (t) => {
  const { port } = await openClub(t);
  const grant = await grantFor('/quiz');
  const header = (value) => `${GRANT}: ${value}`;
  const counted = mock.method(SubtleCrypto.prototype, 'verify');
  t.after(() => counted.mock.restore());
  const wrong = {
    twice: [header(grant), header(grant)],
    'once more with other letters': [header(grant), `${GRANT.toLowerCase()}: ${grant}`],
    'an empty one first': [header(''), header(grant)],
    'an empty one last': [header(grant), header('')],
    empty: [header('')],
    'above 2 KB': [header(`${grant}${'A'.repeat(2048)}`)],
  };
  for (const [name, lines] of Object.entries(wrong)) {
    const text = await rawStatus(port, lines);
    assert.match(text, /^HTTP\/1\.1 403 [^]*\r\nx-foliwake-grant-result: refused\r\n[^]*\r\n\r\nForbidden\n$/i, name);
  }
  assert.match(await rawStatus(port, [header('A'.repeat(20_000))]), /^HTTP\/1\.1 431 /, 'above the limit of Node');
  assert.equal(counted.mock.callCount(), 0);
  assert.match(await rawStatus(port, [header(grant)]), /^HTTP\/1\.1 200 [^]*\r\nx-foliwake-grant-result: full\r\n/i);
  assert.equal(counted.mock.callCount(), 1);
});

test('10,000 requests with junk: 403, no provider, no signature, one line a minute for each reason', async (t) => {
  const { ask, provider, logged } = await openClub(t);
  const counted = mock.method(SubtleCrypto.prototype, 'verify');
  t.after(() => counted.mock.restore());
  let left = 10_000;
  const sender = async () => {
    while (left > 0) {
      left -= 1;
      const { status } = await ask('/quiz', withGrant(`junk-${left}`, member));
      assert.equal(status, 403);
    }
  };
  await Promise.all(Array.from({ length: 40 }, sender));
  const minutes = Math.ceil(process.uptime() / 60) + 1;
  assert.ok(logged.length >= 1 && logged.length <= minutes, `${logged.length} lines`);
  assert.equal(logged[0], '[origin] /quiz: grant refused, the header is not one JWT of at most 2048 bytes');
  assert.deepEqual([provider.calls, counted.mock.callCount()], [[], 0]);
});

test('the next line for a reason comes a minute later, and counts the refusals between', async (t) => {
  const { ask, logged } = await openClub(t);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const refused = async (times) => {
    for (let n = 0; n < times; n += 1) await ask('/quiz', withGrant('junk'));
  };
  const line = '[origin] /quiz: grant refused, the header is not one JWT of at most 2048 bytes';
  await refused(5);
  t.mock.timers.tick(REFUSAL_LOG_INTERVAL_MS - 1);
  await refused(1);
  assert.deepEqual(logged, [line]);
  await ask('/quiz', withGrant(await grantFor('/')));
  assert.deepEqual(logged.splice(1), ['[origin] /quiz: grant refused, it is for another address']);
  t.mock.timers.tick(1);
  await refused(1);
  assert.deepEqual(logged, [line, `${line} (and 5 more since the last such line)`]);
});

test('200 grants at once: each answer is the full one, for one read of the live reference each', async (t) => {
  const { ask, store } = await openClub(t);
  const grants = await Promise.all(Array.from({ length: 200 }, (_, n) => grantFor(QUIZ[n % 2])));
  for (const address of QUIZ) assertGranted(await ask(address, withGrant(await grantFor(address))), 'full');
  const first = store.log.length;
  const start = performance.now();
  const answers = await Promise.all(grants.map((grant, n) => ask(QUIZ[n % 2], withGrant(grant))));
  const took = performance.now() - start;
  for (const answer of answers) assert.deepEqual([answer.headers.get(RESULT), isFull(answer)], ['full', true]);
  const reads = store.log.slice(first).map((entry) => JSON.stringify(entry));
  assert.equal(reads.length, 200);
  assert.ok(reads.every((entry) => entry.includes('refs/live.json')));
  t.diagnostic(`200 grants at once: ${Math.round(took)} ms, ${reads.length} store reads`);
});
