// Website history: a retained page that uses components gets the component
// stylesheet links of its own code release, and a descriptor that fails its
// digest check gives no links (the page is still served).
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, test } from 'node:test';

import { HistoryService } from '../../dist/history/origin.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { cleanupAll, readJson } from '../publish/helpers.js';
import { LIVE_HOST, SITE, buildHistoryFixture } from './fixture.js';

function request(port, host, pathName, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathName, method: 'GET', headers: { host, ...headers } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });
}

let fx;
let service;
let server;
const transform = new Map(); // store key -> (bytes) => bytes

before(async () => {
  const memory = createMemoryStore();
  fx = await buildHistoryFixture(memory);
  // R1's home page claims to use hero, an undeclared component and accordion (in that order).
  const r1 = await readJson(memory, `site-releases/${fx.releases.R1}.json`);
  transform.set(`content-releases/${r1.content_release}.json`, (bytes) => {
    const record = JSON.parse(bytes.toString('utf8'));
    record.entries['/'].metadata.components = ['hero', 'ghost', 'accordion'];
    return Buffer.from(JSON.stringify(record));
  });
  // R3 (frontend Y): its home page uses hero, and its descriptor is altered, so it fails the digest check.
  const r3 = await readJson(memory, `site-releases/${fx.releases.R3}.json`);
  transform.set(`content-releases/${r3.content_release}.json`, (bytes) => {
    const record = JSON.parse(bytes.toString('utf8'));
    record.entries['/'].metadata.components = ['hero'];
    return Buffer.from(JSON.stringify(record));
  });
  transform.set(`code/${r3.code_release}/components/components.json`, (bytes) => Buffer.concat([bytes, Buffer.from(' ')]));
  const store = {
    async get(key) {
      const got = await memory.get(key);
      return got.status === 'ok' && transform.has(key) ? { ...got, body: transform.get(key)(got.body) } : got;
    },
    async putCreateOnly() { throw new Error('history must never write'); },
    async putIfMatch() { throw new Error('history must never write'); },
  };
  service = new HistoryService({
    sites: [{ id: SITE, store, liveHosts: [LIVE_HOST], liveUrl: 'http://127.0.0.1:9', dbPath: fx.dbPath }],
    adminAlive: () => true,
    adminOrigin: 'http://127.0.0.1:8099',
    log: () => {},
  });
  server = await service.listen({ port: 0 });
});

after(async () => {
  server?.close();
  server?.closeAllConnections();
  fx?.publisher.close();
  await cleanupAll();
});

async function home(release) {
  const opened = await service.open({ site: SITE, release, adminSession: 'admin-A', timeZone: 'Europe/Berlin' });
  const url = new URL(opened.url);
  const entered = await request(service.port, url.host, `${url.pathname}${url.search}`);
  assert.equal(entered.status, 303);
  const cookie = entered.headers['set-cookie'][0].split(';')[0];
  return request(service.port, url.host, '/', { cookie });
}

const componentLinks = (html) => [...html.matchAll(/<link rel="stylesheet" href="([^"]+)" data-component-css="([^"]+)">/g)].map((m) => [m[1], m[2]]);

test('a retained page links the CSS of its declared components from its own code release', async () => {
  const res = await home(fx.releases.R1);
  assert.equal(res.status, 200);
  assert.equal(res.headers['x-code-release'], fx.codeX);
  assert.deepEqual(componentLinks(res.text), [
    [`/code/${fx.codeX}/components/accordion/accordion.css`, 'accordion'],
    [`/code/${fx.codeX}/components/hero/hero.css`, 'hero'],
  ]);
  const head = res.text.slice(0, res.text.indexOf('</head>'));
  assert.ok(head.indexOf('styles/styles.css') < head.indexOf('data-component-css'));
  assert.ok(head.indexOf('data-component-css') < head.indexOf('scripts/components.js'));
});

test('a descriptor that fails its digest check gives no links; the page is still served', async () => {
  const res = await home(fx.releases.R3);
  assert.equal(res.status, 200);
  assert.equal(res.headers['x-code-release'], fx.codeY);
  assert.deepEqual(componentLinks(res.text), []);
});
