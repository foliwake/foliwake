// Conformance kit seams C-5: (a) with Fixtures.fetch the
// kit provides op.reportRateLimit with the engine's rules — a response the
// seam's fetch returned in this session is accepted (and returns the
// effective wait), a foreign one is refused, and a block binds the seam's
// fetch; (b) the kit's direct readPage passes the revision the item was
// listed with (never null for a listed revision).
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import sharp from 'sharp';

import { runConformance } from './conformance/index.js';

const seen = { expected: [], reports: [], blocked: [], foreign: [] };
const SECRET = 'remote-fixture-secret-0123456789';
const API = 'https://api.fixture.test';

const descriptor = {
  id: 'remote-report',
  displayName: 'Remote fixture',
  packageVersion: '1.0.0',
  apiVersion: 1,
  normalizationVersion: 'remote-report/1',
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
        return { items: items.map((i) => ({ nativeId: i.id, revision: 'r1', title: i.title })), next: null, complete: true };
      },
      async readPage(request, op) {
        seen.expected.push(request.expectedRevision);
        // C-5a probe: a response of this session can be reported; a foreign one is refused; a block binds the seam's fetch.
        try {
          const probe = await op.fetch('https://probe.fixture.test/ping', { headers: { authorization: `Bearer ${ctx.credentials.token}` } });
          seen.reports.push(op.reportRateLimit(probe, { retryAfterMs: 5_000 }).retryAfterMs);
        } catch (error) {
          if (error.code !== 'SOURCE_RATE_LIMITED') throw error;
          seen.blocked.push(error.retryAfterMs);
        }
        try {
          op.reportRateLimit(new Response('foreign'));
          seen.foreign.push('accepted');
        } catch (error) {
          seen.foreign.push(error instanceof TypeError ? 'refused' : 'other');
        }
        const item = await get(op, `${API}/${settings.space}/items/${request.nativeId}`);
        const image = item.image ? `![${item.title}](${item.image})\n` : '';
        const markdown = new TextEncoder().encode(`---\nid: ${request.pageId}\npath: /remote/${item.slug}\ntitle: ${item.title}\n---\n\n# ${item.title}\n\nText.\n${image}`);
        const origin = { kind: 'element', document: request.nativeId, tab: null, element: 'body', field: null };
        return { kind: 'ready', nativeId: request.nativeId, pageId: request.pageId, revision: 'r1', normalizationVersion: descriptor.normalizationVersion, fetchedAt: new Date().toISOString(), document: `${item.slug}.md`, markdown, locations: { kind: 'ranges', ranges: [{ fromLine: 1, toLine: image ? 10 : 9, origin }] }, media: item.image ? [{ name: item.image, handle: item.image, origin: { ...origin, element: 'image' } }] : [], diagnostics: [] };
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
  if (u.host === 'probe.fixture.test') return new Response('pong');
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


test('C-5: reports of session responses accepted (effective wait returned), foreign ones refused, blocks bind the seam; readPage always got the listed revision', () => {
  assert.ok(seen.reports.length > 0, JSON.stringify(seen));
  assert.ok(seen.reports.every((ms) => ms > 0 && ms <= 5_000), JSON.stringify(seen.reports));
  assert.ok(seen.blocked.length > 0, 'a later probe in the same session met the block');
  assert.ok(seen.foreign.length > 0 && seen.foreign.every((f) => f === 'refused'), JSON.stringify(seen.foreign));
  assert.ok(seen.expected.length > 0 && seen.expected.every((r) => r === 'r1'), `expectedRevision: ${JSON.stringify(seen.expected)}`);
});
