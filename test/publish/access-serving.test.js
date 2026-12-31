// Live access control in the origin: open and closed paths, service tokens, headers, aggregates,
// one pointer read per request, and origins without access control unchanged.
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { after, test } from 'node:test';

import { SignJWT, exportJWK, generateKeyPair } from 'jose';

import { startOrigin } from '@foliwake/origin/server';
import { createServiceTokenVerifier } from '@foliwake/origin/service-token';
import { compileGlob } from '@foliwake/release-formats/query';
import { createMemoryStore } from '../../dist/store/memory.js';
import { cleanupAll, commitCode, git, makeWorkspace, open, writeContent } from './helpers.js';

after(cleanupAll);

const { publicKey, privateKey } = await generateKeyPair('ES256', { extractable: true });
const other = await generateKeyPair('ES256', { extractable: true });
const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'ES256', use: 'sig' };

async function token(claims = {}, { key = privateKey, kid = 'k1', iat = Math.floor(Date.now() / 1000), lifetime = 60, alg = 'ES256' } = {}) {
  return new SignJWT({ path: '/lessons/a', ...claims })
    .setProtectedHeader({ alg, kid })
    .setIssuer('lessons-next')
    .setAudience('site:local')
    .setIssuedAt(iat)
    .setExpirationTime(iat + lifetime)
    .sign(key);
}

const page = (id, route) => `---\nid: ${id}\npath: ${route}\ntitle: Title ${id}\ndescription: Secret ${id}\nlang: ru\n---\n\n# Title ${id}\n\nBody of ${id}\n`;
const ACCESS = 'version: 1\nallow: ["/open", "/open.json", "/mixed.json"]\ndeny: ["/lessons/**"]\n';
const QUERY = `version: 1
indices:
  open:
    include: ["/open"]
    target: /open.json
    properties: [title]
  mixed:
    include: ["/**"]
    target: /mixed.json
    properties: [title]
`;

async function site(t, { access = ACCESS, control } = {}) {
  const ws = await makeWorkspace();
  await writeFile(path.join(ws, 'query.yaml'), QUERY);
  git(ws, 'add', 'query.yaml');
  if (access !== null) {
    await writeFile(path.join(ws, 'access.yaml'), access);
    git(ws, 'add', 'access.yaml');
  }
  commitCode(ws, 'rules');
  const store = createMemoryStore();
  const publisher = await open(ws, store);
  t.after(() => publisher.close());
  await publisher.init({});
  await writeContent(ws, 'open.md', page('open', '/open'));
  await writeContent(ws, 'lesson.md', page('lesson', '/lessons/a'));
  await publisher.publish({ pages: ['open', 'lesson'] });
  const reads = [];
  const counting = { get: (key, ...rest) => (reads.push(key), store.get(key, ...rest)) };
  const verifyToken = control ?? createServiceTokenVerifier({ issuer: 'lessons-next', keys: [jwk] });
  const server = await startOrigin({ port: 0, store: counting, log() {}, access: control === null ? null : { verifyToken } });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { port: server.address().port, reads, store, ws, publisher };
}

function get(port, pathname, { headers = {}, method = 'GET' } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });
}
const bearer = (value) => ({ headers: { Authorization: `Bearer ${value}` } });

test('an open path is public and revalidated; a closed path answers 401 without a token and reveals nothing', async (t) => {
  const { port } = await site(t);
  const open_ = await get(port, '/open');
  assert.equal(open_.status, 200);
  assert.equal(open_.headers['cache-control'], 'public, max-age=0, must-revalidate');
  assert.equal(open_.headers['cdn-cache-control'], undefined);
  for (const route of ['/lessons/a', '/lessons/a.plain.html', '/lessons/none', '/lessons/none.plain.html', '/other']) {
    const res = await get(port, route);
    assert.equal(res.status, 401, route);
    assert.equal(res.headers['www-authenticate'], 'Bearer');
    assert.equal(res.headers['cache-control'], 'no-store');
    assert.doesNotMatch(res.text, /Secret|Body/);
  }
});

test('a valid token opens exactly its path, privately, for GET, HEAD and 304', async (t) => {
  const { port } = await site(t);
  const auth = bearer(await token());
  const res = await get(port, '/lessons/a', auth);
  assert.equal(res.status, 200);
  assert.match(res.text, /Body of lesson/);
  assert.equal(res.headers['cache-control'], 'private, no-store');
  assert.equal(res.headers['cdn-cache-control'], undefined);
  assert.equal(res.headers['cache-tag'], undefined);
  assert.equal(res.headers['x-robots-tag'], 'noindex');
  const head = await get(port, '/lessons/a', { ...auth, method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.headers['cache-control'], 'private, no-store');
  const revalidated = await get(port, '/lessons/a', { headers: { ...auth.headers, 'If-None-Match': res.headers.etag } });
  assert.equal(revalidated.status, 304);
  assert.equal(revalidated.headers['cache-control'], 'private, no-store');
  const plain = await get(port, '/lessons/a.plain.html', auth);
  assert.equal(plain.status, 401, 'a token names one exact URL');
  const forPlain = await get(port, '/lessons/a.plain.html', bearer(await token({ path: '/lessons/a.plain.html' })));
  assert.equal(forPlain.status, 200);
  assert.equal(forPlain.headers['cache-control'], 'private, no-store');
  assert.equal(forPlain.headers['content-security-policy'] !== undefined, true);
});

test('conditional requests cannot learn a closed page without a token', async (t) => {
  const { port } = await site(t);
  const { headers } = await get(port, '/lessons/a', bearer(await token()));
  const res = await get(port, '/lessons/a', { headers: { 'If-None-Match': headers.etag } });
  assert.equal(res.status, 401);
  assert.equal(res.headers.etag, undefined);
});

test('forged, foreign, expired, long-lived and wrong-site tokens are refused', async (t) => {
  const { port } = await site(t);
  const now = Math.floor(Date.now() / 1000);
  const bad = [
    await token({}, { key: other.privateKey }),
    await token({}, { kid: 'unknown' }),
    await token({}, { iat: now - 600 }),
    await token({}, { lifetime: 3600 }),
    await token({}, { iat: now + 600 }),
    await token({ path: '/other' }),
    await new SignJWT({ path: '/lessons/a' }).setProtectedHeader({ alg: 'ES256', kid: 'k1' }).setIssuer('lessons-next').setAudience('site:other').setIssuedAt(now).setExpirationTime(now + 60).sign(privateKey),
    await new SignJWT({ path: '/lessons/a' }).setProtectedHeader({ alg: 'ES256', kid: 'k1' }).setIssuer('somebody').setAudience('site:local').setIssuedAt(now).setExpirationTime(now + 60).sign(privateKey),
    await new SignJWT({ path: '/lessons/a' }).setProtectedHeader({ alg: 'HS256', kid: 'k1' }).setIssuer('lessons-next').setAudience('site:local').setIssuedAt(now).setExpirationTime(now + 60).sign(new TextEncoder().encode('x'.repeat(32))),
    'not-a-token',
  ];
  for (const value of bad) assert.equal((await get(port, '/lessons/a', bearer(value))).status, 401, value.slice(0, 30));
  assert.equal((await get(port, '/lessons/a', { headers: { Authorization: 'Basic abc' } })).status, 401);
});

test('an index is open only if every listed page is; a sitemap address is no page', async (t) => {
  const { port } = await site(t);
  const open_ = await get(port, '/open.json');
  assert.equal(open_.status, 200);
  assert.match(open_.text, /Title open/);
  const mixed = await get(port, '/mixed.json');
  assert.equal(mixed.status, 401);
  assert.doesNotMatch(mixed.text, /lesson/);
  const withToken = await get(port, '/mixed.json?limit=1', bearer(await token({ path: '/mixed.json' })));
  assert.equal(withToken.status, 200);
  assert.equal(withToken.headers['cache-control'], 'private, no-store');
  for (const headers of [{}, bearer(await token({ path: '/sitemap.xml' })).headers]) {
    assert.equal((await get(port, '/sitemap.xml', { headers })).status, 404, 'this site has none');
  }
});

test('a release without access.yaml is closed everywhere; assets stay available and access.yaml is not served', async (t) => {
  const { port } = await site(t, { access: null });
  assert.equal((await get(port, '/open')).status, 401);
  const closed = await site(t);
  const { text } = await get(closed.port, '/open');
  const cd = /\/code\/(cd_[0-9a-f]+)\//.exec(text)[1];
  assert.equal((await get(closed.port, `/code/${cd}/styles/styles.css`)).status, 200);
  assert.equal((await get(closed.port, `/code/${cd}/access.yaml`)).status, 404);
});

test('one pointer read per request, and encoded or dotted paths never reach the rules', async (t) => {
  const { port, reads } = await site(t);
  reads.length = 0;
  await get(port, '/open');
  assert.equal(reads.filter((k) => k === 'refs/live.json').length, 1);
  reads.length = 0;
  await get(port, '/lessons/a', bearer(await token()));
  assert.equal(reads.filter((k) => k === 'refs/live.json').length, 1);
  for (const route of ['/%6fpen', '/lessons/%61', '/open/../lessons/a', '/lessons/./a']) assert.equal((await get(port, route)).status, 404, route);
});

test('/index.plain.html: the root alias follows the root rule, and the ambiguous answer needs both pages open', async (t) => {
  for (const [access, expected] of [
    ['version: 1\nallow: ["/index"]\ndeny: ["/"]\n', 401],
    ['version: 1\nallow: ["/", "/index"]\n', 409],
  ]) {
    const { port, ws, publisher } = await site(t, { access });
    await writeContent(ws, 'index-page.md', page('index-page', '/index'));
    await publisher.publish({ pages: ['home', 'index-page'] }); // `home` is the workspace's root page
    assert.equal((await get(port, '/index.plain.html')).status, expected, access);
    assert.equal((await get(port, '/index.plain.html', { method: 'HEAD' })).status, expected, access);
  }
  const rootOnly = await site(t, { access: 'version: 1\nallow: ["/"]\n' });
  await rootOnly.publisher.publish({ pages: ['home'] });
  assert.equal((await get(rootOnly.port, '/index.plain.html')).status, 200);
});

test('a damaged access.yaml is a 503, not an open or legacy answer', async (t) => {
  const { port, store } = await site(t);
  const first = await get(port, '/open');
  assert.equal(first.status, 200);
  const cd = /\/code\/(cd_[0-9a-f]+)\//.exec(first.text)[1];
  const fresh = await startOrigin({
    port: 0,
    log() {},
    access: { verifyToken: async () => false },
    store: { get: async (key, ...rest) => (key === `code/${cd}/access.yaml` ? { status: 'ok', body: Buffer.from('version: 1\nallow: ["/**"]\n') } : store.get(key, ...rest)) },
  });
  t.after(() => new Promise((resolve) => fresh.close(resolve)));
  const res = await get(fresh.address().port, '/lessons/a');
  assert.equal(res.status, 503);
  assert.doesNotMatch(res.text, /Body/);
});

test('an emergency deny beats tokens and open rules, covers the plain URL and assets, and answers before any read', async (t) => {
  const { port, store } = await site(t);
  const { text } = await get(port, '/open');
  const css = /\/code\/cd_[0-9a-f]+\/[^"]+\.css/.exec(text)[0];
  const reads = [];
  const denied = await startOrigin({
    port: 0,
    log() {},
    store: { get: (key, ...rest) => (reads.push(key), store.get(key, ...rest)) },
    access: {
      verifyToken: async () => true,
      emergencyDeny: ['/open', '/lessons/**', '/code/**'].map(compileGlob),
    },
  });
  t.after(() => new Promise((resolve) => denied.close(resolve)));
  const p = denied.address().port;
  for (const route of ['/open', '/open.plain.html', '/lessons/a', '/lessons/a.plain.html', css]) {
    const res = await get(p, route, bearer('anything'));
    assert.equal(res.status, 403, route);
    assert.equal(res.headers['cache-control'], 'no-store');
    assert.doesNotMatch(res.text, /Body/);
  }
  assert.deepEqual(reads, []);
});

// Starts an origin whose store publishes once, right after the first pointer read: the pointer moves mid-request.
async function originPublishingAfterFirstPointerRead(t, { store, emergencyDeny, publish }) {
  let pending = publish;
  const server = await startOrigin({
    port: 0,
    log() {},
    store: {
      async get(key, ...rest) {
        const result = await store.get(key, ...rest);
        if (key === 'refs/live.json' && pending) {
          const publishNow = pending;
          pending = null;
          await publishNow();
        }
        return result;
      },
    },
    access: { verifyToken: async () => false, emergencyDeny: emergencyDeny.map(compileGlob) },
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return server.address().port;
}

test('a publication during a request cannot put an emergency-denied page into the index that was checked', async (t) => {
  const { store, ws, publisher } = await site(t, { access: 'version: 1\nallow: ["/**"]\n' });
  const port = await originPublishingAfterFirstPointerRead(t, {
    store,
    emergencyDeny: ['/later'],
    publish: async () => {
      await writeContent(ws, 'later.md', page('later', '/later'));
      await publisher.publish({ pages: ['later'] });
    },
  });
  const during = await get(port, '/mixed.json');
  assert.equal(during.status, 200, 'answered from the release that was checked');
  assert.doesNotMatch(during.text, /Title later/);
  assert.match(during.text, /Title open/);
  assert.equal((await get(port, '/mixed.json')).status, 403, 'the next request sees the published release and refuses');
});

test('an index under an emergency deny is checked, authorized and answered with one pointer read', async (t) => {
  const { store } = await site(t, { access: 'version: 1\nallow: ["/open", "/open.json"]\n' });
  const reads = [];
  const server = await startOrigin({
    port: 0,
    log() {},
    store: { get: (key, ...rest) => (reads.push(key), store.get(key, ...rest)) },
    access: { verifyToken: async (value) => value === 'good', emergencyDeny: ['/not-listed'].map(compileGlob) },
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { port } = server.address();
  const pointerReads = () => reads.filter((key) => key === 'refs/live.json').length;

  const cases = [
    { route: '/open.json', options: {}, status: 200 },
    { route: '/mixed.json', options: {}, status: 401 },
    { route: '/mixed.json', options: bearer('good'), status: 200 },
    { route: '/missing.json', options: {}, status: 401 },
    { route: '/missing.json', options: bearer('good'), status: 404 },
  ];
  for (const { route, options, status } of cases) {
    reads.length = 0;
    assert.equal((await get(port, route, options)).status, status, route);
    assert.equal(pointerReads(), 1, route);
  }
});

test('an index whose rows cannot be read for an unknown reason is a 500, not a 401 or a 403', async (t) => {
  const { port, reads, store } = await site(t);
  assert.equal((await get(port, '/open.json')).status, 200, 'anyone may read the index');
  const indexKey = reads.find((key) => key.includes('index'));
  assert.ok(indexKey, reads.join(' '));

  for (const emergencyDeny of [[], ['/not-listed'].map(compileGlob)]) {
    let isDown = true;
    const failing = {
      async get(key, ...rest) {
        if (isDown && key === indexKey) throw new Error('socket hang up');
        return store.get(key, ...rest);
      },
    };
    const access = { verifyToken: async () => false, emergencyDeny };
    const server = await startOrigin({ port: 0, store: failing, log() {}, access });
    t.after(() => new Promise((resolve) => server.close(resolve)));
    const down = await get(server.address().port, '/open.json');
    assert.equal(down.status, 500);
    assert.equal(down.headers['cache-control'], 'no-store');
    isDown = false;
    assert.equal((await get(server.address().port, '/open.json')).status, 200, 'repaired');
  }
});

test('an index under an emergency deny on a site with nothing published says so after one pointer read', async (t) => {
  const reads = [];
  const store = createMemoryStore();
  const server = await startOrigin({
    port: 0,
    log() {},
    store: { get: (key, ...rest) => (reads.push(key), store.get(key, ...rest)) },
    access: { verifyToken: async () => false, emergencyDeny: ['/x'].map(compileGlob) },
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const res = await get(server.address().port, '/mixed.json');
  assert.equal(res.status, 404);
  assert.match(res.text, /has been published/);
  assert.deepEqual(reads, ['refs/live.json']);
});

test('without access control nothing changes, even with access.yaml in the release', async (t) => {
  const { port } = await site(t, { control: null });
  const res = await get(port, '/lessons/a');
  assert.equal(res.status, 200);
  assert.match(res.headers['cache-control'], /^public, max-age=0$/);
  assert.match(res.headers['cdn-cache-control'], /max-age=300/);
});
