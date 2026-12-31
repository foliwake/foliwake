// Golden responses of the origin over a fixed store: status, headers, body hash and the exact sequence of
// store reads, for each kind of route, in every mode. A refactor must leave all of it unchanged; a
// deliberate change regenerates golden.json with UPDATE_ORIGIN_GOLDEN=1 and shows up in the diff.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import '../isolate-ledger.js';
import { startOrigin } from '@foliwake/origin/server';
import { compileGlob } from '@foliwake/release-formats/query';

const here = path.dirname(fileURLToPath(import.meta.url));
const objects = JSON.parse(readFileSync(path.join(here, 'store.json'), 'utf8'));
const GOLDEN_FILE = path.join(here, 'golden.json');
const TRANSPORT_HEADERS = new Set(['date', 'connection', 'keep-alive', 'transfer-encoding']);
const TOKEN = 'preview-token-0123456789abcdef0123456789';

function fixedStore(reads, overrides = {}) {
  return {
    async get(key) {
      reads.push(key);
      const object = overrides[key] ?? objects[key];
      if (!object) return { status: 'missing' };
      return { status: 'ok', body: Buffer.from(object.base64, 'base64'), token: `"${key}"`, contentType: object.contentType };
    },
  };
}

function memoryCache() {
  const entries = new Map();
  return { match: async (key) => entries.get(key) ?? null, put: (key, entry) => entries.set(key, entry) };
}

function request(port, pathname, { headers = {}, method = 'GET' } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const kept = Object.fromEntries(Object.entries(res.headers).filter(([name]) => !TRANSPORT_HEADERS.has(name)).sort(([a], [b]) => a.localeCompare(b)));
        resolve({ status: res.statusCode, headers: kept, bodySha256: createHash('sha256').update(Buffer.concat(chunks)).digest('hex') });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

const code = Object.keys(objects).find((key) => key.startsWith('code/') && key.endsWith('.css'));
const media = Object.keys(objects).find((key) => key.startsWith('media/'));
const ROUTES = [
  '/', '/index', '/open', '/open?x=1', '/lessons/a', '/missing', '/open.plain.html', '/lessons/a.plain.html', '/index.plain.html', '/missing.plain.html',
  '/open-list.json', '/open-list.json?limit=1&offset=0', '/open-list.json?limit=-1', '/mixed-list.json', '/missing-list.json', '/sitemap.xml', '/robots.txt',
  `/${code}`, `/${code}.missing`, ...(media ? [`/${media}`] : []), '/media/nothing', '/%6fpen', '/open/../lessons/a', '/lessons/./a',
];
const VARIANTS = [
  { name: 'GET' },
  { name: 'HEAD', method: 'HEAD' },
  { name: 'token', headers: { Authorization: 'Bearer good' } },
  { name: 'bad token', headers: { Authorization: 'Bearer bad' } },
  { name: 'conditional', conditional: true },
];

const verifyToken = async (token) => token === 'good';
const MODES = {
  'live, plain': () => ({ channel: 'live' }),
  'live, access': () => ({ channel: 'live', access: { verifyToken } }),
  'live, access, emergency': () => ({ channel: 'live', access: { verifyToken, emergencyDeny: ['/open', '/code/**'].map(compileGlob) } }),
  'live, access, cache cold and warm': () => ({ channel: 'live', access: { verifyToken }, responseCache: memoryCache() }),
  'live, cache only': () => ({ channel: 'live', responseCache: memoryCache() }),
  'preview, no token set': () => ({ channel: 'preview' }),
  'preview, token': () => ({ channel: 'preview', authToken: TOKEN }),
};

async function runMode(name, options) {
  const reads = [];
  const server = await startOrigin({ port: 0, log() {}, store: fixedStore(reads), ...options });
  const { port } = server.address();
  const results = {};
  try {
    for (const route of ROUTES) {
      let etag;
      for (const variant of VARIANTS) {
        const headers = { ...variant.headers };
        if (options.authToken) headers.Authorization = `Basic ${Buffer.from(`preview:${TOKEN}`).toString('base64')}`;
        if (variant.conditional) {
          if (!etag) continue;
          headers['If-None-Match'] = etag;
        }
        reads.length = 0;
        const response = await request(port, route, { headers, method: variant.method });
        etag ??= response.headers.etag;
        results[`${route} [${variant.name}]`] = { ...response, reads: [...reads] };
      }
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
  return results;
}

test('origin responses and store reads match the golden file in every mode', async () => {
  const actual = {};
  for (const [name, options] of Object.entries(MODES)) actual[name] = await runMode(name, options());
  if (process.env.UPDATE_ORIGIN_GOLDEN === '1') {
    writeFileSync(GOLDEN_FILE, `${JSON.stringify(actual, null, 1)}\n`);
    return;
  }
  const golden = JSON.parse(readFileSync(GOLDEN_FILE, 'utf8'));
  for (const [mode, routes] of Object.entries(golden)) {
    for (const [route, expected] of Object.entries(routes)) assert.deepEqual(actual[mode][route], expected, `${mode}: ${route}`);
  }
  assert.deepEqual(Object.keys(actual), Object.keys(golden));
});
