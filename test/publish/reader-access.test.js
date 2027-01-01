// Who gets which version of a page with closed blocks: the page and its plain HTML, GET and HEAD, on live, preview and
// branch hosts; what the provider may answer; and that a page without closed blocks never notices any of it.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, test } from 'node:test';

import { createSitesOrigin } from '@foliwake/origin/server';
import { createBranchManager } from '../../dist/branches/index.js';
import { blobKey } from '../../dist/publish/records.js';
import { CLUB, GOLD, preparedCode, siteYaml } from './closed-pages.js';
import { NEXT, SECRETS, clubSite, entryOf, preview, reviewed, write } from './club-site.js';
import { ORIGIN, keepingCache, nodeOrigin, request } from './delivery-origins.js';
import { cleanupAll, dbIn, git } from './helpers.js';
import { done } from './settings-listener.js';
import { clubProvider, releaseOnCode } from './test-readers.js';

after(cleanupAll);

const ADDRESSES = ['/quiz', '/quiz.plain.html'];
const SITEMAP = 'sitemap: true\n';
const member = { headers: { Cookie: 'sid=member-session' } };

/** The club's site with the quiz page live, and a live listener that asks `provider`. */
async function openClub(t, provider = clubProvider()) {
  const site = await clubSite(t);
  await write(site, {});
  const release = await reviewed(site, await preview(site));
  return { ...site, release, provider, ...(await nodeOrigin(t, site.store, { readers: provider })) };
}

const republished = async (site, page) => {
  await write(site, page);
  return reviewed(site, await preview(site));
};

const isFull = ({ text }) => SECRETS.some((secret) => text.includes(secret));

function assertPublic(answer, label) {
  assert.equal(answer.status, 200, label);
  const said = `${answer.text}\n${JSON.stringify([...answer.headers])}`;
  for (const secret of SECRETS) assert.ok(!said.includes(secret), `${label}: ${secret}`);
  assert.match(answer.text, /Members see why/, label);
}

function assertPerReader({ headers }, label) {
  assert.equal(headers.get('cache-control'), 'private, no-store', label);
  for (const name of ['etag', 'cache-tag', 'cdn-cache-control']) assert.equal(headers.get(name), null, label);
}

test('guest, member, guest and the other way round: only the member gets the full version', async (t) => {
  const { ask, logged } = await openClub(t);
  for (const address of ADDRESSES) {
    for (const turns of [
      [{}, member, member, {}],
      [member, {}, {}, member],
    ]) {
      for (const turn of turns) {
        const answer = await ask(address, turn);
        assertPerReader(answer, address);
        if (turn === member) {
          assert.ok(isFull(answer), address);
          assert.doesNotMatch(answer.text, /Members see why/, 'the invitation is for the others');
        } else assertPublic(answer, address);
      }
    }
  }
  assert.deepEqual(logged, [], 'an ordinary yes or no is not logged');
});

test('HEAD has the headers of the version that GET gives the same reader', async (t) => {
  const { ask } = await openClub(t);
  for (const address of ADDRESSES) {
    const lengths = [];
    for (const reader of [{}, member]) {
      const got = await ask(address, reader);
      const head = await ask(address, { ...reader, method: 'HEAD' });
      const headersOf = ({ headers }) => [...headers].filter(([name]) => name !== 'date');
      assert.deepEqual([head.status, head.text, headersOf(head)], [200, '', headersOf(got)]);
      lengths.push(head.headers.get('content-length'));
    }
    assert.notEqual(lengths[0], lengths[1]);
  }
});

test('a conditional request is never confirmed, with a validator of the time before the marks either', async (t) => {
  const site = await clubSite(t);
  await republished(site, { right: null });
  const { ask } = await nodeOrigin(t, site.store, { readers: clubProvider() });
  const old = {};
  for (const address of ADDRESSES) {
    old[address] = (await ask(address)).headers.get('etag');
    const again = await ask(address, { headers: { 'If-None-Match': old[address] } });
    assert.equal(again.status, 304, 'an ordinary page is confirmed');
  }
  await republished(site, {});
  for (const address of ADDRESSES) {
    for (const condition of [old[address], '*', `W/${old[address]}`]) {
      for (const method of ['GET', 'HEAD']) {
        const headers = { 'If-None-Match': condition, 'If-Modified-Since': new Date().toUTCString() };
        const answer = await ask(address, { method, headers });
        assert.equal(answer.status, 200, `${method} ${address} ${condition}`);
        assertPerReader(answer, address);
        const full = await ask(address, { method, headers: { ...headers, ...member.headers } });
        assert.equal(full.status, 200);
      }
    }
  }
});

const inAnHour = () => Date.now() + 3_600_000;
const session = (more) => ({ kind: 'session', state: 'signed-in', rights: [CLUB], validUntil: inAnHour(), ...more });

/** What a provider can answer besides the one yes; `reason`: what the log says, null: nothing. */
const REFUSED = {
  'a guest': { answer: () => session({ state: 'guest' }), reason: null },
  'no right': { answer: () => session({ rights: [] }), reason: null },
  'another right': { answer: () => session({ rights: [GOLD, 'club', 'club.read.more'] }), reason: null },
  'an answer that is no longer valid': { answer: () => session({ validUntil: Date.now() - 1 }), reason: null },
  'no deadline': { answer: () => session({ validUntil: null }), reason: /named no moment/ },
  'an endless deadline': { answer: () => session({ validUntil: Infinity }), reason: /named no moment/ },
  'a deadline that is not a number': { answer: () => session({ validUntil: NaN }), reason: /named no moment/ },
  'a deadline as text': { answer: () => session({ validUntil: String(inAnHour()) }), reason: /unknown shape/ },
  'rights as text': { answer: () => session({ rights: CLUB }), reason: /unknown shape/ },
  'an unknown state': { answer: () => session({ state: 'member' }), reason: /unknown shape/ },
  'no state': { answer: () => session({ state: undefined }), reason: /unknown shape/ },
  'another kind': { answer: () => session({ kind: 'redirect', location: '/login' }), reason: /unknown shape/ },
  'a session of a guest with the right': { answer: () => session({ state: 'guest', rights: [CLUB] }), reason: null },
  'rights that only contain the name': {
    answer: () => session({ rights: ['club.*', 'CLUB.READ', '!club.read'] }),
    reason: null,
  },
  'rights as a set': { answer: () => session({ rights: new Set([CLUB]) }), reason: /unknown shape/ },
  'a right as an object': { answer: () => session({ rights: [new String(CLUB)] }), reason: /unknown shape/ },
  'a deadline as a date': { answer: () => session({ validUntil: new Date(inAnHour()) }), reason: /unknown shape/ },
  'a deadline in seconds': { answer: () => session({ validUntil: inAnHour() / 1000 }), reason: null },
  'a list': { answer: () => [session()], reason: /unknown shape/ },
  nothing: { answer: () => undefined, reason: /unknown shape/ },
  null: { answer: () => null, reason: /unknown shape/ },
  'a yes': { answer: () => true, reason: /unknown shape/ },
  unavailable: { answer: () => ({ kind: 'unavailable' }), reason: /is unavailable/ },
  'an error': {
    answer: () => {
      throw new Error('token sk_secret was refused');
    },
    reason: /the provider failed$/,
  },
  'a rejection': { answer: () => Promise.reject(new Error('token sk_secret was refused')), reason: /failed$/ },
  'an answer that fails when it is read': {
    answer: () => Object.defineProperty({}, 'kind', { get: () => assert.fail('sk_secret') }),
    reason: /failed$/,
  },
};

test('every answer but a signed-in session with the right and a moment to come gives the public version', async (t) => {
  let answer;
  const provider = { read: () => answer() };
  const { ask, logged } = await openClub(t, provider);
  for (const [name, refusedCase] of Object.entries(REFUSED)) {
    answer = refusedCase.answer;
    for (const address of ADDRESSES) {
      logged.length = 0;
      const given = await ask(address, member);
      assertPublic(given, name);
      assertPerReader(given, name);
      if (refusedCase.reason === null) assert.deepEqual(logged, [], name);
      else {
        assert.equal(logged.length, 1, name);
        assert.match(logged[0], refusedCase.reason, name);
        assert.match(logged[0], /^\[origin\] \/quiz: public version, /, name);
        assert.doesNotMatch(logged[0], /sk_secret|member-session/, name);
      }
    }
  }
  answer = () => session();
  assert.ok(isFull(await ask('/quiz', member)), 'and that one answer opens the page');
});

test('a provider that does not answer in time is not waited for, and is told so', async (t) => {
  let signal;
  const provider = {
    read(request) {
      ({ signal } = request);
      return new Promise((resolve) => setTimeout(() => resolve(session()), 10_000).unref());
    },
  };
  const { ask, logged } = await openClub(t, provider);
  assertPublic(await ask('/quiz', member), 'late');
  assert.equal(signal.aborted, true);
  assert.match(logged.join('\n'), /\/quiz: public version, the provider did not answer within 2000 ms/);
});

test('nothing a browser can write into the address or a header names a role', async (t) => {
  const { ask } = await openClub(t);
  for (const address of ADDRESSES) {
    for (const query of ['?version=full', '?access=club.read', '?role=member&rights=club.read']) {
      assertPublic(await ask(`${address}${query}`), query);
    }
    const headers = { 'X-Role': 'member', 'X-Foliwake-Rights': CLUB, Cookie: 'role=member; rights=club.read' };
    assertPublic(await ask(address, { headers }), 'headers');
    assert.ok(isFull(await ask(`${address}?version=public`, member)), '`version` does nothing on live');
  }
});

test('the provider gets the site, the address as the reader knows it, and the headers of the request', async (t) => {
  const seen = [];
  const { ask } = await openClub(t, {
    async read({ signal, ...request }) {
      seen.push([request.site, request.method, request.url, request.headers.cookie, signal.aborted]);
      return { kind: 'unavailable' };
    },
  });
  await ask('/quiz?from=mail', member);
  await ask('/quiz.plain.html', { method: 'HEAD' });
  assert.deepEqual(seen, [
    ['local', 'GET', `${ORIGIN}/quiz?from=mail`, 'sid=member-session', false],
    ['local', 'HEAD', `${ORIGIN}/quiz.plain.html`, undefined, false],
  ]);
});

test('a full body that is missing or damaged is 503 for the member, and the guest reads on', async (t) => {
  const site = await openClub(t);
  const fullKey = blobKey((await entryOf(site)).full.body);
  const DAMAGE = {
    missing: async () => ({ status: 'missing' }),
    damaged: async (key) => ({ ...(await site.store.get(key)), body: Buffer.from('<p>SecretOne, and more</p>') }),
  };
  for (const [damage, broken] of Object.entries(DAMAGE)) {
    const store = { ...site.store, get: (key) => (key === fullKey ? broken(key) : site.store.get(key)) };
    // A new listener: no body is in its cache yet.
    const { ask, logged } = await nodeOrigin(t, store, { readers: site.provider });
    for (const address of ADDRESSES) {
      const answer = await ask(address, member);
      assert.equal(answer.status, 503, damage);
      assert.equal(answer.headers.get('cache-control'), 'no-store');
      assert.ok(!isFull(answer));
      assertPublic(await ask(address), damage);
    }
    assert.ok(!isFull({ text: logged.join('\n') }));
  }
});

test('an edit of the closed text reaches the member at both addresses, and a rollback takes it back', async (t) => {
  const site = await openClub(t);
  const given = async (reader) => (await Promise.all(ADDRESSES.map((at) => site.ask(at, reader)))).map((a) => a.text);
  const publicBefore = await given({});
  await republished(site, { text: NEXT });
  for (const text of await given(member)) assert.match(text, /SecretTwo/);
  assert.equal((await given({}))[1], publicBefore[1], 'the public body keeps its bytes');
  for (const address of ADDRESSES) assertPublic(await site.ask(address), address);
  done(await site.publisher.rollback({ to: site.release }));
  for (const text of await given(member)) {
    assert.match(text, /SecretOne/);
    assert.doesNotMatch(text, /SecretTwo/);
  }
});

test('with another right the old members lose the full version and the new ones get it, until a rollback', async (t) => {
  const site = await openClub(t);
  const gold = { headers: { Cookie: 'sid=gold-session' } };
  const opened = async () => {
    const answers = [];
    for (const reader of [member, gold, {}]) {
      for (const address of ADDRESSES) answers.push(isFull(await site.ask(address, reader)));
    }
    return answers;
  };
  const CLUB_READS = [true, true, false, false, false, false];
  const GOLD_READS = [false, false, true, true, false, false];
  assert.deepEqual(await opened(), CLUB_READS);
  const codeRelease = await preparedCode(site, siteYaml(GOLD, SITEMAP));
  await write(site, { right: GOLD });
  const prepared = done(await site.publisher.prepareMigration({ codeRelease })).siteRelease;
  assert.deepEqual(await opened(), CLUB_READS, 'a prepared migration changes nothing on live');
  done(await site.publisher.commitMigration({ preview: prepared }));
  assert.deepEqual(await opened(), GOLD_READS);
  done(await site.publisher.rollback({ to: site.release }));
  assert.deepEqual(await opened(), CLUB_READS);
});

test('a membership that begins or ends needs no release', async (t) => {
  const site = await openClub(t);
  const generation = async () => (await site.ask('/quiz')).headers.get('x-site-generation');
  const before = await generation();
  site.provider.sessions.set('new-session', { rights: [] });
  const reader = { headers: { Cookie: 'sid=new-session' } };
  const opens = async () => isFull(await site.ask('/quiz', reader));
  assert.equal(await opens(), false);
  site.provider.sessions.set('new-session', { rights: [CLUB] });
  assert.equal(await opens(), true);
  site.provider.sessions.set('new-session', { rights: [CLUB], validUntil: Date.now() - 1 });
  assert.equal(await opens(), false);
  site.provider.sessions.delete('member-session');
  assertPublic(await site.ask('/quiz', member), 'signed out');
  assert.equal(await generation(), before);
});

test('without its last closed block the page is an ordinary one: cached again, and nobody asks who reads', async (t) => {
  const site = await openClub(t);
  await republished(site, { right: null });
  const { calls } = site.provider;
  calls.length = 0;
  for (const address of ADDRESSES) {
    const answer = await site.ask(address, member);
    assert.equal(answer.headers.get('cache-control'), 'public, max-age=0');
    for (const name of ['etag', 'cache-tag', 'cdn-cache-control']) assert.ok(answer.headers.get(name), name);
  }
  assert.deepEqual(calls, []);
  done(await site.publisher.rollback({ to: site.release }));
  assertPublic(await site.ask('/quiz'), 'closed again');
  assert.ok(isFull(await site.ask('/quiz', member)));
});

test('pages without closed blocks: the same answers and reads with a provider, which is never asked', async (t) => {
  const site = await clubSite(t, siteYaml(null, SITEMAP));
  const provider = clubProvider();
  const answers = [];
  for (const options of [{}, { readers: provider }]) {
    const { ask } = await nodeOrigin(t, site.store, options);
    const first = site.store.log.length;
    const given = [];
    for (const address of ['/', '/index.plain.html', '/quizzes.json', '/sitemap.xml', '/nowhere']) {
      for (const method of ['GET', 'HEAD']) {
        const { status, headers, text } = await ask(address, { method, ...member });
        given.push([address, method, status, [...headers].filter(([name]) => name !== 'date'), text]);
      }
    }
    const etag = (await ask('/')).headers.get('etag');
    given.push((await ask('/', { headers: { 'If-None-Match': etag } })).status);
    answers.push({ given, reads: site.store.log.slice(first) });
  }
  assert.ok(answers[0].reads.length > 5, 'the store tells its reads');
  assert.equal(answers[0].given.at(-1), 304);
  assert.deepEqual(answers[1], answers[0]);
  assert.deepEqual(provider.calls, []);
});

test('a listener without a provider has the public version for everyone', async (t) => {
  const site = await openClub(t);
  const { ask } = await nodeOrigin(t, site.store);
  for (const address of ADDRESSES) {
    const answer = await ask(address, member);
    assertPublic(answer, address);
    assertPerReader(answer, address);
  }
});

test('live code that does not declare the right opens nothing, and the log says so', async (t) => {
  const site = await openClub(t);
  const other = await preparedCode(site, siteYaml(GOLD, SITEMAP));
  await releaseOnCode(site.store, other, 'live');
  site.provider.calls.length = 0;
  for (const address of ADDRESSES) {
    const answer = await site.ask(address, { headers: { Cookie: 'sid=gold-session' } });
    assertPublic(answer, address);
    assertPerReader(answer, address);
  }
  assert.deepEqual(site.provider.calls, []);
  assert.match(site.logged.join('\n'), /\/quiz: public version, code cd_\w+ does not declare the right/);
});

test('a preview on code without the right is 409 at both addresses; on its own code it is shown', async (t) => {
  const site = await openClub(t);
  const { ask } = await nodeOrigin(t, site.store, { channel: 'preview', liveUrl: null });
  for (const address of ADDRESSES) assert.equal((await ask(address)).status, 200);
  const other = await preparedCode(site, siteYaml(GOLD, SITEMAP));
  await releaseOnCode(site.store, other, 'preview');
  for (const address of ADDRESSES) {
    for (const method of ['GET', 'HEAD']) {
      const answer = await ask(address, { method });
      assert.equal(answer.status, 409, address);
      assert.equal(answer.headers.get('x-code-release'), other);
      assert.ok(!isFull(answer));
      if (method === 'GET') assert.match(answer.text, /does not declare that right/);
    }
  }
  assert.equal((await ask('/')).status, 200, 'other pages are shown');
});

test('a branch whose code has no `readers` is 409 at both addresses', async (t) => {
  const site = await openClub(t);
  const without = await preparedCode(site, siteYaml(null, SITEMAP));
  const sourceRevision = `git:${git(site.ws, 'rev-parse', 'HEAD')}`;
  const branches = await createBranchManager({
    store: site.store,
    dbPath: dbIn(site.ws),
    defaultBranch: 'main',
    settingsDelivery: async () => null,
  });
  t.after(() => branches.close());
  const select = async (branch, codeRelease) =>
    done(await branches.select({ branch, codeRelease, sourceRevision, requestedBy: 'test' }));
  await select('plain', without);
  await select('club', site.codeRelease);
  const { ask } = await nodeOrigin(t, site.store, { channel: 'preview', liveUrl: null });
  for (const address of ADDRESSES) {
    const refusedAnswer = await ask(address, { headers: { Host: 'plain.localhost' } });
    assert.equal(refusedAnswer.status, 409, address);
    assert.ok(!isFull(refusedAnswer));
    assertPublic(await ask(address, { headers: { Host: 'club.localhost' } }), address);
  }
});

test('a provider is refused for a preview listener and beside a cache that every reader shares', async (t) => {
  const { store } = await clubSite(t);
  const readers = clubProvider();
  const host = { id: 'club', store, liveHosts: ['club.example.com'] };
  const both = [{ ...host, readers, responseCache: keepingCache() }];
  assert.throws(() => createSitesOrigin({ sites: both }), /readers and responseCache exclude each other/);
  await assert.rejects(
    nodeOrigin(t, store, { channel: 'preview', liveUrl: null, readers }),
    /only supported for the live/,
  );
});

test('two sites of one listener have providers of their own, and a replaced one is used at once', async (t) => {
  const site = await openClub(t);
  const refusing = { read: async () => ({ kind: 'unavailable' }) };
  const club = { id: 'club', store: site.store, liveHosts: ['club.example.com'], readers: site.provider };
  const other = { id: 'other', store: site.store, liveHosts: ['other.example.com'], readers: refusing };
  const logged = [];
  const server = createSitesOrigin({ sites: [club, other], log: (text) => logged.push(text) });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const read = async (Host) =>
    isFull(await request(server.address().port, '/quiz', { headers: { Host, ...member.headers } }));
  assert.deepEqual([await read('club.example.com'), await read('other.example.com')], [true, false]);
  assert.match(logged.join('\n'), /^\[site other\] \[origin\] \/quiz: public version, the provider is unavailable$/);
  server.replaceSites([{ ...club, readers: refusing }, other]);
  assert.equal(await read('club.example.com'), false);
});
