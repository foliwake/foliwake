// The conformance kit's test-only fetch seam (`Fixtures.fetch`).
// A remote-style plugin that reads everything through op.fetch from fixed
// endpoints runs the whole kit against in-memory fixtures. The seam lives
// only in the kit (it wraps the session); a production sync of the same
// plugin uses the approved fetch and cannot reach the fixture host.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import sharp from 'sharp';

import { syncSource } from '../../dist/sources/coordinator.js';
import { runConformance } from './conformance/index.js';
import { NO_PUBLISHED, inlineRegistry, makeSite, removeDir, tempDir } from './helpers.js';

const SECRET = 'remote-fixture-secret-0123456789';
const API = 'https://api.fixture.test';

const descriptor = {
  id: 'remote-fixture',
  displayName: 'Remote fixture',
  packageVersion: '1.0.0',
  apiVersion: 1,
  normalizationVersion: 'remote-fixture/1',
  configSchema: { type: 'object', properties: { space: { type: 'string', title: 'Space', minLength: 1, maxLength: 40 } }, required: ['space'] },
  credentialSchema: [{ name: 'token', label: 'Token', required: true, description: 'API token' }],
  capabilities: { readMode: 'observed-current', media: true, originKinds: ['element'], preservesLayout: false },
  help: { summary: 'fixture', links: [], supported: [], unsupported: [] },
};

const plugin = {
  descriptor,
  validateConfig: () => ({ ok: true }),
  async create(settings, ctx) {
    const get = async (op, url) => {
      const response = await op.fetch(url, { headers: { authorization: `Bearer ${ctx.credentials.token}` } });
      if (response.status === 401) throw Object.assign(new Error('unauthorized'), { code: 'SOURCE_UNAUTHORIZED' });
      if (!response.ok) throw Object.assign(new Error(`status ${response.status}`), { code: 'SOURCE_UNAVAILABLE' });
      return response.json();
    };
    return {
      async checkConnection(op) {
        await get(op, `${API}/${settings.space}/items`);
        return { ok: true, target: `${API}/${settings.space}`, revision: null, binding: `fixture:${settings.space}`, diagnostics: [] };
      },
      async beginScan() {
        return { scanId: 'scan', consistency: 'observed-current', revision: null, binding: `fixture:${settings.space}` };
      },
      async listItems(_scanId, _cursor, op) {
        const items = await get(op, `${API}/${settings.space}/items`);
        return { items: items.map((i) => ({ nativeId: i.id, revision: null, title: i.title })), next: null, complete: true };
      },
      async readPage(request, op) {
        const item = await get(op, `${API}/${settings.space}/items/${request.nativeId}`);
        const image = item.image ? `![${item.title}](${item.image})\n` : '';
        const markdown = new TextEncoder().encode(`---\nid: ${request.pageId}\npath: /remote/${item.slug}\ntitle: ${item.title}\n---\n\n# ${item.title}\n\nText.\n${image}`);
        const origin = { kind: 'element', document: request.nativeId, tab: null, element: 'body', field: null };
        return { kind: 'ready', nativeId: request.nativeId, pageId: request.pageId, revision: null, normalizationVersion: descriptor.normalizationVersion, fetchedAt: new Date().toISOString(), document: `${item.slug}.md`, markdown, locations: { kind: 'ranges', ranges: [{ fromLine: 1, toLine: image ? 10 : 9, origin }] }, media: item.image ? [{ name: item.image, handle: item.image, origin: { ...origin, element: 'image' } }] : [], diagnostics: [] };
      },
      async readMedia(request, op) {
        const response = await op.fetch(`${API}/${settings.space}/media/${request.handle}`, { headers: { authorization: `Bearer ${ctx.credentials.token}` } });
        if (!response.ok) return { kind: 'error', diagnostic: { code: 'SOURCE_ITEM_MISSING', severity: 'error', operation: 'readMedia', source: ctx.sourceId, nativeId: request.nativeId, origin: null, message: `media ${request.handle} is not available (${response.status})`, fix: null, retryable: false }, retryable: false, retryAfterMs: null };
        return { kind: 'ready', bytes: new Uint8Array(await response.arrayBuffer()), mediaType: 'image/png', revision: null };
      },
      async close() {},
    };
  },
};

// In-memory upstream answering the fixed endpoints; a fresh one per kit setup
// (the kit's tests run one after another), with every optional hook (round 5:
// rename, broken media, a change during a fetch, unavailable, empty).
const PNG = Uint8Array.from(await sharp({ create: { width: 4, height: 3, channels: 3, background: '#3366aa' } }).png().toBuffer()); // a plain copy (the wasm build of sharp returns shared memory)
let upstream = null;
const freshUpstream = () => ({
  items: [
    { id: 'doc-a', slug: 'a', title: 'A', image: 'a.png' },
    { id: 'doc-b', slug: 'b', title: 'B', image: null },
  ],
  media: new Map([['a.png', PNG]]),
  down: false,
});
async function fixtureFetch(url, init = {}) {
  if (upstream.down) return new Response('', { status: 503 });
  if (init.headers?.authorization !== `Bearer ${SECRET}`) return new Response('', { status: 401 });
  const u = new URL(url);
  if (u.host !== 'api.fixture.test') return new Response('', { status: 404 });
  const parts = u.pathname.split('/').filter(Boolean);
  if (parts.length === 2 && parts[1] === 'items') return Response.json(upstream.items);
  if (parts.length === 3 && parts[1] === 'media') {
    const bytes = upstream.media.get(parts[2]);
    return bytes ? new Response(bytes, { headers: { 'content-type': 'image/png' } }) : new Response('', { status: 404 });
  }
  const item = upstream.items.find((i) => i.id === parts[2]);
  return item ? Response.json(item) : new Response('', { status: 404 });
}

const conformancePlugin = { id: descriptor.id, packageVersion: '1.0.0', normalizationVersion: descriptor.normalizationVersion, descriptor, plugin };
runConformance({
  plugin: conformancePlugin,
  fixtures: {
    setup: async () => {
      upstream = freshUpstream();
      const state = upstream;
      return {
        source: { id: 'remote', owns: ['/remote'], settings: { space: 'demo' }, credentials: { token: 'REMOTE_TOKEN' } },
        env: { REMOTE_TOKEN: SECRET },
        secret: SECRET,
        // the item keeps its id (its identity); its address and title change
        rename: async () => void Object.assign(state.items[0], { slug: 'a-renamed', title: 'A renamed' }),
        breakMedia: async () => void state.media.clear(),
        change: async () => void (state.items[1].title = 'B changed'),
        makeUnavailable: async () => void (state.down = true),
        makeEmpty: async () => void (state.items = []),
      };
    },
    fetch: fixtureFetch,
  },
});

test('Fixtures.fetch is a kit-only seam: a production sync of the same plugin uses the approved fetch', async () => {
  const dir = await tempDir('remote-fixture');
  try {
    const registry = inlineRegistry(plugin);
    const site = makeSite({ dir, sources: [{ id: 'remote', plugin: 'remote-fixture', owns: ['/remote'], settings: { space: 'demo' }, credentials: { token: 'REMOTE_TOKEN' } }], registry });
    const result = await syncSource(site, 'remote', { registry, env: { REMOTE_TOKEN: SECRET }, publishedPages: NO_PUBLISHED });
    assert.equal(result.accepted, false);
    assert.match(result.message, /api\.fixture\.test/);
    assert.ok(!JSON.stringify(result).includes(SECRET));
  } finally {
    await removeDir(dir);
  }
});
