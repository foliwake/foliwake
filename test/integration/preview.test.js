// Preview is a separate, protected listener (releases contract §3.4, §8.1). Uses the memory store and the real publisher.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { promisify } from 'node:util';

import sharp from 'sharp';

import { assertBindAllowed, startOrigin } from '@foliwake/origin/server';
import { createPublisher } from '../../dist/publish/index.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { createWorkspace } from './helpers.js';

const TOKEN = 'preview-token-for-tests-0123456789abcdef';
const basic = (user, password) => `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`;
const AUTH = { Authorization: basic('preview', TOKEN) };

async function listen(store, options) {
  const server = await startOrigin({ store, site: 'test', port: 0, log() {}, ...options });
  return {
    origin: `${options.tls ? 'https' : 'http'}://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

const get = (origin, pathname, headers = {}) => fetch(origin + pathname, { headers, redirect: 'manual' });

function assetUrls(html) {
  const urls = new Set();
  for (const match of html.matchAll(/(?:src|href)="(\/(?:media|code)\/[^"]+)"/g)) urls.add(match[1]);
  for (const match of html.matchAll(/srcset="([^"]+)"/g)) {
    for (const candidate of match[1].split(',')) urls.add(candidate.trim().split(/\s+/)[0]);
  }
  return [...urls];
}

describe('preview channel', () => {
  let workspace;
  let store;
  let publisher;
  let live;
  let preview;

  before(async () => {
    workspace = await createWorkspace();
    store = createMemoryStore();
    publisher = await createPublisher({
      store,
      dbPath: path.join(workspace.cwd, '.foliwake', 'publisher.sqlite'),
      cwd: workspace.cwd,
      site: 'test',
      settleDelayMs: 5,
    });
    live = await listen(store, { channel: 'live' });
    preview = await listen(store, { channel: 'preview' });
  });

  after(async () => {
    publisher?.close();
    await live?.close();
    await preview?.close();
    await workspace?.remove();
  });

  test('before any preview the preview listener has nothing, uncacheably', async () => {
    const res = await get(preview.origin, '/');
    assert.equal(res.status, 404);
    assert.equal(res.headers.get('cache-control'), 'no-store, private');
    assert.equal(res.headers.get('x-robots-tag'), 'noindex');
  });

  test('a draft is visible in preview only; live stays unchanged', async () => {
    for (const result of [
      await publisher.init({ requestedBy: 'test' }),
      await publisher.publish({ pages: ['home', 'questions'], requestedBy: 'test' }),
    ]) {
      assert.ok(['committed', 'done'].includes(result.state), JSON.stringify(result));
    }
    await workspace.replace('content/questions.md', 'Can I study offline?', 'Draft - can I study on the train?');
    const result = await publisher.preview({ pages: ['questions'], requestedBy: 'test' });
    assert.equal(result.state, 'done', JSON.stringify(result));

    const draft = await get(preview.origin, '/questions');
    assert.equal(draft.status, 200);
    const html = await draft.text();
    assert.match(html, /Draft - can I study on the train\?/);
    assert.match(html, /data-env="preview"/);
    assert.equal(draft.headers.get('cache-control'), 'no-store, private');
    assert.equal(draft.headers.get('x-robots-tag'), 'noindex');
    assert.equal(draft.headers.get('cdn-cache-control'), null);
    assert.equal(draft.headers.get('cache-tag'), null);

    const liveHtml = await (await get(live.origin, '/questions')).text();
    assert.doesNotMatch(liveHtml, /Draft - /);
    assert.match(liveHtml, /data-env="live"/);

    // Unpublished live pages come from the live entries copied into preview.
    assert.equal((await get(preview.origin, '/')).status, 200);
    assert.equal((await get(preview.origin, '/help')).status, 404);
  });

  test('preview media and code are served by the preview listener only', async () => {
    // Different pixels, so every re-encoded variant differs from the live image's.
    await workspace.write('content/images/draft.jpg', await sharp(workspace.file('content/images/road.jpg')).flop().jpeg().toBuffer());
    await workspace.replace('content/index.md', 'src: ./images/road.jpg', 'src: ./images/draft.jpg');
    const result = await publisher.preview({ pages: ['home'], requestedBy: 'test' });
    assert.equal(result.state, 'done', JSON.stringify(result));

    const html = await (await get(preview.origin, '/')).text();
    const urls = assetUrls(html);
    assert.ok(urls.some((u) => u.startsWith('/media/')), html);
    assert.ok(urls.some((u) => u.startsWith('/code/')), html);
    for (const url of urls) {
      const res = await get(preview.origin, url);
      assert.equal(res.status, 200, `preview ${url}`);
      assert.equal(res.headers.get('cache-control'), 'no-store, private', url);
    }
    // Draft media is not reachable through the live listener.
    for (const url of urls.filter((u) => u.startsWith('/media/'))) {
      assert.equal((await get(live.origin, url)).status, 404, `live ${url}`);
    }
    // Draft variants are stored once, at their shared key (contract §2), and never copied under preview/.
    for (const url of urls.filter((u) => u.startsWith('/media/'))) {
      assert.ok(store.keys().includes(url.slice(1)), `${url} stored at its shared key`);
      assert.ok(!store.keys().includes(`preview${url}`), `${url} has no preview copy`);
    }
  });

  test('the preview listener never reads the live pointer, and vice versa', async () => {
    store.log.length = 0;
    await get(preview.origin, '/');
    assert.ok(!store.log.some(([, key]) => key === 'refs/live.json'), JSON.stringify(store.log));
    store.log.length = 0;
    await get(live.origin, '/');
    assert.ok(!store.log.some(([, key]) => key === 'refs/preview.json' || key.startsWith('preview/')), JSON.stringify(store.log));
  });

  test('with a token every preview request needs credentials, including every srcset variant and code', async () => {
    const protectedPreview = await listen(store, { channel: 'preview', authToken: TOKEN });
    try {
      const page = await get(protectedPreview.origin, '/');
      assert.equal(page.status, 401);
      assert.match(page.headers.get('www-authenticate'), /^Basic realm="Foliwake preview"/);
      assert.equal(page.headers.get('cache-control'), 'no-store, private');
      assert.equal((await get(protectedPreview.origin, '/', { Authorization: basic('preview', 'wrong') })).status, 401);
      assert.equal((await get(protectedPreview.origin, '/', { Authorization: basic('admin', TOKEN) })).status, 401);

      const html = await (await get(protectedPreview.origin, '/', AUTH)).text();
      const urls = assetUrls(html);
      assert.ok(urls.length >= 3, urls.join(', '));
      for (const url of urls) {
        assert.equal((await get(protectedPreview.origin, url)).status, 401, `unauthenticated ${url}`);
        assert.equal((await get(protectedPreview.origin, url, AUTH)).status, 200, `authenticated ${url}`);
      }
      assert.equal((await get(protectedPreview.origin, '/nope')).status, 401, 'even 404s are behind the gate');
    } finally {
      await protectedPreview.close();
    }
  });

  test('network preview requires HTTPS and a strong token; live stays on loopback', () => {
    const tls = { cert: 'x', key: 'y' };
    assert.throws(() => assertBindAllowed({ channel: 'preview', host: '0.0.0.0' }), /requires HTTPS/);
    assert.throws(() => assertBindAllowed({ channel: 'preview', host: '0.0.0.0', tls }), /FOLIWAKE_PREVIEW_TOKEN/);
    assert.throws(() => assertBindAllowed({ channel: 'preview', host: '0.0.0.0', tls, authToken: 'short' }), /at least 32/);
    assert.doesNotThrow(() => assertBindAllowed({ channel: 'preview', host: '0.0.0.0', tls, authToken: TOKEN }));
    assert.throws(() => assertBindAllowed({ channel: 'live', host: '0.0.0.0', tls, authToken: TOKEN }), /loopback only/);
    assert.doesNotThrow(() => assertBindAllowed({ channel: 'preview', host: '127.0.0.1' }));
  });

  test('HTTPS preview with credentials works end to end', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-tls-'));
    try {
      await promisify(execFile)('openssl', [
        'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=127.0.0.1',
        '-addext', 'subjectAltName=IP:127.0.0.1',
        '-keyout', path.join(dir, 'key.pem'), '-out', path.join(dir, 'cert.pem'),
      ]);
      const cert = await readFile(path.join(dir, 'cert.pem'));
      const key = await readFile(path.join(dir, 'key.pem'));
      const secure = await listen(store, { channel: 'preview', authToken: TOKEN, tls: { cert, key } });
      try {
        const request = (headers) =>
          new Promise((resolve, reject) => {
            https
              .get(`${secure.origin}/`, { ca: cert, headers }, (res) => {
                res.resume();
                res.on('end', () => resolve(res.statusCode));
              })
              .on('error', reject);
          });
        assert.equal(await request({}), 401);
        assert.equal(await request(AUTH), 200);
      } finally {
        await secure.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
