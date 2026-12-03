// What the app server and the delivery Worker share with the origin, proved end to end in Node:
// - tokens signed by @foliwake/server are accepted by the origin for exactly their path, and refused when the
//   path, lifetime, kid or signature is wrong; the key set the Workers read (TOKEN_PUBLIC_JWK) is parsed by the
//   same function, as a JWK Set or, as before, one JWK;
// - the Worker's asset cache and the origin use one definition of an asset URL;
// - an emergency deny is checked in both places: the Worker's cache never answers a denied asset, and the
//   origin answers 403.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { SignJWT, importJWK } from 'jose';
import { parseFoliwakeConfig } from '@foliwake/server/config';
import { createOriginClient } from '@foliwake/server/origin';
import { startOrigin } from '@foliwake/origin/server';
import { assetKeyOf, UNSERVED_ROOT_FILES } from '@foliwake/origin/asset-urls';
import { assetCacheKey, FRESH_MS } from '@foliwake/origin/response-cache';
import { createServiceTokenVerifier, parseServiceTokenKeys } from '@foliwake/origin/service-token';
import { compileGlob, globMatches } from '@foliwake/release-formats/query';
import { assetFromCache } from '../../packages/worker-origin/src/asset-response.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import {
  CLOSED_REQUESTS,
  ISSUER,
  KID,
  OLD_KID,
  PUBLIC_KEY_SET,
  SITE,
  current,
  previous,
  serviceTokenConfig,
  signerEnv,
  stranger,
} from '../helpers/service-token-fixture.js';
import { REPO, cleanupAll, commitCode, git, makeWorkspace, open, writeContent } from './helpers.js';

after(cleanupAll);

const page = (id, route) => {
  const frontMatter = `---\nid: ${id}\npath: ${route}\ntitle: Title ${id}\nlang: ru\n---\n`;
  return `${frontMatter}\n# Title ${id}\n\nBody of ${id}\n`;
};
const ACCESS = 'version: 1\nallow: ["/open"]\ndeny: ["/lessons/**"]\n';
const QUERY = [
  'version: 1',
  'indices:',
  '  mixed:',
  '    include: ["/**"]',
  '    target: /mixed.json',
  '    properties: [title]',
  '',
].join('\n');

async function site(t, { emergencyDeny = [] } = {}) {
  const ws = await makeWorkspace();
  await writeFile(path.join(ws, 'query.yaml'), QUERY);
  await writeFile(path.join(ws, 'access.yaml'), ACCESS);
  git(ws, 'add', 'query.yaml', 'access.yaml');
  commitCode(ws, 'rules');
  const store = createMemoryStore();
  const publisher = await open(ws, store, { sitemapOrigin: 'https://example.org' });
  t.after(() => publisher.close());
  await publisher.init({});
  await writeContent(ws, 'open.md', page('open', '/open'));
  await writeContent(ws, 'lesson.md', page('lesson', '/lessons/a'));
  await publisher.publish({ pages: ['open', 'lesson'] });
  // The keys exactly as a Worker reads them.
  const verifyToken = createServiceTokenVerifier({ issuer: ISSUER, keys: parseServiceTokenKeys(PUBLIC_KEY_SET) });
  const access = { verifyToken, emergencyDeny: emergencyDeny.map(compileGlob) };
  const server = await startOrigin({ port: 0, store, log() {}, access });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { port: server.address().port };
}

function raw(port, pathname, { method = 'GET', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ status: res.statusCode, headers: res.headers, text });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

// A client of @foliwake/server for the origin, recording the Authorization header of each request.
function appClient(port, env = signerEnv(), configOptions = {}) {
  const sent = [];
  const fetch = (url, init) => {
    sent.push(init.headers.Authorization);
    return globalThis.fetch(url, init);
  };
  const remote = serviceTokenConfig(`http://127.0.0.1:${port}`, configOptions);
  const config = parseFoliwakeConfig(JSON.stringify(remote));
  return { client: createOriginClient(config, env, { fetch }), sent };
}

/** A token signed by hand, to vary what @foliwake/server always gets right. */
async function sign(claims, options = {}) {
  const { key = current.privateJwk, kid = KID, lifetime = 60, iat = Math.floor(Date.now() / 1000) } = options;
  return new SignJWT(claims)
    .setProtectedHeader({ alg: 'ES256', kid })
    .setIssuer(ISSUER)
    .setAudience(`site:${SITE}`)
    .setIssuedAt(iat)
    .setExpirationTime(iat + lifetime)
    .sign(await importJWK(key, 'ES256'));
}

describe('@foliwake/server tokens at the origin', () => {
  test('every closed request of the shared set is accepted with its token and refused without', async (t) => {
    const { port } = await site(t);
    const { client } = appClient(port);
    for (const { method, path: requestPath } of CLOSED_REQUESTS) {
      const res = await client.request('live', requestPath, { method });
      assert.equal(res.status, 200, `${method} ${requestPath}`);
      assert.equal(res.headers.get('cache-control'), 'private, no-store');
      if (method === 'GET') assert.match(await res.text(), /lesson/);
      const without = await raw(port, requestPath, { method });
      assert.equal(without.status, 401, `${method} ${requestPath} without a token`);
    }
  });

  test('the key being rotated out still opens, through the same key set', async (t) => {
    const { port } = await site(t);
    const { client } = appClient(port, signerEnv(previous.privateJwk), { kid: OLD_KID });
    assert.equal((await client.request('live', '/lessons/a')).status, 200);
  });

  const refusalTitle =
    'a token is refused for another path, after its lifetime, with an unknown kid or a forged signature';
  test(refusalTitle, async (t) => {
    const { port } = await site(t);
    const { client, sent } = appClient(port);
    assert.equal((await client.request('live', '/lessons/a')).status, 200);
    const [authorization] = sent;
    const bearer = (value) => ({ headers: { Authorization: value } });
    const token = authorization.slice('Bearer '.length);

    const plainBody = await raw(port, '/lessons/a.plain.html', bearer(authorization));
    assert.equal(plainBody.status, 401, 'path: the page token does not open its plain body');
    const now = Math.floor(Date.now() / 1000);
    /** The token's own header and signature over different claims. */
    const withAlteredClaims = () => {
      const [header, , signature] = token.split('.');
      const claims = { path: '/lessons/a', iss: ISSUER, aud: `site:${SITE}`, iat: now, exp: now + 60, extra: 1 };
      const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
      return `${header}.${payload}.${signature}`;
    };
    const lastFour = token.endsWith('AAAA') ? 'BBBB' : 'AAAA';
    const refused = {
      'exp - iat over 120 s': await sign({ path: '/lessons/a' }, { lifetime: 600 }),
      expired: await sign({ path: '/lessons/a' }, { iat: now - 3600 }),
      'unknown kid': await sign({ path: '/lessons/a' }, { kid: 'nobody' }),
      'signature by a key nobody lists': await sign({ path: '/lessons/a' }, { key: stranger.privateJwk }),
      'signature altered': `${token.slice(0, -4)}${lastFour}`,
      'claims altered': withAlteredClaims(),
    };
    for (const [why, value] of Object.entries(refused)) {
      assert.equal((await raw(port, '/lessons/a', bearer(`Bearer ${value}`))).status, 401, why);
    }
    const control = await sign({ path: '/lessons/a' });
    assert.equal((await raw(port, '/lessons/a', bearer(`Bearer ${control}`))).status, 200, 'the control token opens');
  });

  test('a client whose kid the delivery does not list is refused', async (t) => {
    const { port } = await site(t);
    const env = signerEnv({ ...current.privateJwk, kid: 'unlisted' });
    const { client } = appClient(port, env, { kid: 'unlisted' });
    assert.equal((await client.request('live', '/lessons/a')).status, 401);
  });
});

describe('TOKEN_PUBLIC_JWK', () => {
  test('a JWK Set lists keys by kid; one JWK is still read', () => {
    assert.deepEqual(parseServiceTokenKeys(PUBLIC_KEY_SET).map((key) => key.kid), [KID, OLD_KID]);
    assert.deepEqual(parseServiceTokenKeys(JSON.stringify(current.publicJwk)), [current.publicJwk]);
  });

  test('bad values are refused with messages that do not show them', () => {
    const { d } = current.privateJwk;
    const elevenKeys = Array.from({ length: 11 }, (_, i) => ({ ...current.publicJwk, kid: `k${i}` }));
    const cases = [
      [undefined, /is not set/],
      ['', /is not set/],
      [`{"keys": [${JSON.stringify(current.privateJwk)}`, /is not valid JSON/],
      ['[]', /must be a JSON object/],
      [JSON.stringify({ keys: [] }), /1–10 public keys/],
      [JSON.stringify({ keys: elevenKeys }), /1–10 public keys/],
      [JSON.stringify({ keys: [current.privateJwk] }), /is a private key/],
      [JSON.stringify(current.privateJwk), /is a private key/],
      [JSON.stringify({ keys: [{ ...current.publicJwk, kid: undefined }] }), /needs a "kid"/],
      [JSON.stringify({ keys: [current.publicJwk, { ...previous.publicJwk, kid: KID }] }), /listed twice/],
      [JSON.stringify({ keys: [{ ...current.publicJwk, crv: 'P-384' }] }), /ES256 public key/],
      [JSON.stringify({ keys: [{ ...current.publicJwk, alg: 'RS256' }] }), /"alg" must be "ES256"/],
      [JSON.stringify({ keys: [{ ...current.publicJwk, use: 'enc' }] }), /"use" must be "sig"/],
    ];
    for (const [value, pattern] of cases) {
      assert.throws(() => parseServiceTokenKeys(value), (error) => {
        assert.match(error.message, pattern);
        assert.match(error.message, /TOKEN_PUBLIC_JWK/);
        assert.ok(!error.message.includes(d));
        return true;
      });
    }
  });

  test('both Workers read their keys with it', async () => {
    for (const file of ['index.js', 'broker.js']) {
      const source = await readFile(path.join(REPO, 'packages/worker-origin/src', file), 'utf8');
      assert.match(source, /parseServiceTokenKeys\(env\.TOKEN_PUBLIC_JWK\)/, file);
      assert.doesNotMatch(source, /JSON\.parse\(env\.TOKEN_PUBLIC_JWK\)/, file);
    }
  });
});

describe('the Worker and the origin share their delivery rules', () => {
  test('asset URL shapes: one definition', async () => {
    const hash = 'a'.repeat(64);
    assert.equal(assetKeyOf(`/media/${hash}.png`), `media/${hash}.png`);
    assert.equal(assetKeyOf('/code/cd_0123abcd/scripts/blocks.js'), 'code/cd_0123abcd/scripts/blocks.js');
    const notAssets = [
      '/media/abc.png',
      `/media/${hash}`,
      `/media/${hash}.PNG`,
      '/code/cr_01/x.js',
      '/code/cd_01',
      '/lessons/a',
      ...UNSERVED_ROOT_FILES.map((file) => `/code/cd_01${file}`),
    ];
    for (const pathname of notAssets) {
      assert.equal(assetKeyOf(pathname), null, pathname);
    }
    assert.deepEqual(UNSERVED_ROOT_FILES, ['/access.yaml', '/site.yaml']);
    for (const file of ['asset-response.js', 'edge-cache.js']) {
      const source = await readFile(path.join(REPO, 'packages/worker-origin/src', file), 'utf8');
      const originRules = /CODE_FILE_URL|MEDIA_FILE_URL|access\.yaml|\b300\b/;
      assert.doesNotMatch(source, originRules, `${file} keeps no copy of the origin's rules`);
    }
    const edgeCacheSource = await readFile(path.join(REPO, 'packages/worker-origin/src/edge-cache.js'), 'utf8');
    assert.match(edgeCacheSource, /FRESH_MS \/ 1000/);
    assert.equal(FRESH_MS, 5 * 60 * 1000);
  });

  const emergencyDenyTitle =
    'an emergency deny is checked by both: the Worker cache never answers a denied asset, the origin answers 403';
  test(emergencyDenyTitle, async (t) => {
    const globs = ['/code/**'];
    const { port } = await site(t, { emergencyDeny: globs });
    const open_ = await raw((await site(t)).port, '/open');
    const assetPath = /\/code\/cd_[0-9a-f]+\/[^"]+\.css/.exec(open_.text)[0];
    const assetKey = assetKeyOf(assetPath);
    assert.ok(assetKey, assetPath);

    // A copy of the asset in the Worker's cache, as the origin would have stored it.
    const headers = { 'Content-Type': 'text/css', ETag: '"x"', 'Content-Length': '1' };
    const entry = { headers, freshUntil: null, closed: false };
    const edgeCache = {
      lookup: async (key) => (key === assetCacheKey(SITE, assetKey) ? { response: new Response('x'), entry } : null),
    };
    const compiled = globs.map(compileGlob);
    const matchesDeny = (p) => compiled.some((glob) => globMatches(glob, p));
    const options = (denied) => ({
      site: SITE,
      edgeCache,
      maxAssetBytes: 1 << 20,
      isEmergencyDenied: (p) => denied && matchesDeny(p),
    });
    const request = new Request(`https://delivery.example${assetPath}`);

    const hit = await assetFromCache(request, assetPath, options(false));
    assert.equal(hit.status, 200, 'not denied: the cache answers');
    assert.equal(hit.headers.get('x-cache'), 'HIT');
    const deniedHit = await assetFromCache(request, assetPath, options(true));
    assert.equal(deniedHit, null, 'denied: the cache leaves it to the origin');

    const denied = await raw(port, assetPath);
    assert.equal(denied.status, 403, 'the origin refuses the denied asset');
    assert.equal(denied.headers['cache-control'], 'no-store');
  });
});
