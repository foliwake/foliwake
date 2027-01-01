// The integration review route links block CSS like the origin, and a missing
// or invalid component descriptor only drops those links (200, logged once).
// One hand-made preview release in a memory store; the runtime is a stub with
// just what the review route reads.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { codeReleaseId } from '@foliwake/versioned-repository/foliwake-records';
import { DEFAULT_SITE_CONFIG } from '@foliwake/release-formats/site-config';
import { startIntegrationServer } from '../../dist/integration/server.js';
import { digestBytes, hexOf } from '../../dist/shared/canonical.js';
import { createMemoryStore } from '../../dist/store/memory.js';

const CR = `cr_${'2'.repeat(64)}`;
const USER = 'reviewer';
const PASSWORD = 'review-password';
const AUTH = { Authorization: `Basic ${Buffer.from(`${USER}:${PASSWORD}`).toString('base64')}` };
const BODY = Buffer.from('<section data-component="hero" class="hero"><h2 data-field="title">Hi</h2></section>');
const SHELL = { html_contract: 1, lang: 'en', metadata_fields: ['title'], stylesheets: ['styles/styles.css'], module_scripts: ['scripts/components.js'] };
const DESCRIPTOR = { htmlContract: 1, components: { hero: { css: true, js: false }, accordion: { css: false, js: true } } };

const put = (store, key, value) => store.putCreateOnly(key, Buffer.isBuffer(value) ? value : Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)), 'application/json');

// One review target over a release whose code release `cd` has `descriptor` (null: not stored).
async function reviewSite(cdHex, descriptor) {
  const source = Buffer.from('version: 1\n# private source\n');
  const css = Buffer.from('body {}');
  const record = {
    schema: 'code-release/1',
    html_contract: 1,
    shell: 'shell.json',
    component_assets: 'components/components.json',
    files: { 'site.yaml': digestBytes(source), 'styles/styles.css': digestBytes(css) },
    site_settings: { version: 1, min_reader: 1, config: { ...DEFAULT_SITE_CONFIG, future: 'private option' } },
    variant: cdHex,
  };
  const cd = codeReleaseId(record);
  const SR = `sr_${cdHex.repeat(32)}`; // the review route caches releases by this ID
  const store = createMemoryStore();
  await put(store, `preview/site-releases/${SR}.json`, { content_release: CR, code_release: cd, html_contract: 1 });
  await put(store, `preview/content-releases/${CR}.json`, {
    html_contract: 1,
    entries: { '/p': { page_id: 'p1', body: digestBytes(BODY), media: [], metadata: { title: 'P', description: null, components: ['hero', 'accordion', 'ghost'] } } },
  });
  await put(store, `code-releases/${cd}.json`, record);
  await put(store, `code/${cd}/site.yaml`, source);
  await put(store, `code/${cd}/styles/styles.css`, css);
  await put(store, `code/${cd}/shell.json`, SHELL);
  if (descriptor !== null) await put(store, `code/${cd}/components/components.json`, descriptor);
  await put(store, `preview/blobs/sha256/${hexOf(digestBytes(BODY))}`, BODY);
  const target = { targetId: `rt_${cdHex.repeat(32)}`, connectionId: 'c1', previewRelease: SR, codeRelease: cd, pages: [{ path: '/p', pageId: 'p1', nid: 1 }], related: [], createdAt: '2026-11-01T00:00:00.000Z' };
  return { cd, store, target };
}

describe('review route component stylesheets', () => {
  const sites = {};
  const logs = [];
  let server;
  let origin;

  before(async () => {
    sites.ok = await reviewSite('a', DESCRIPTOR);
    sites.missing = await reviewSite('b', null);
    sites.invalid = await reviewSite('c', '{ not json');
    const runtimes = new Map(Object.entries(sites).map(([name, site]) => [name, {
      config: { id: 'c1', drupalOrigin: 'http://drupal.example.test' },
      engine: { store: site.store },
      store: { getTarget: (id) => (id === site.target.targetId ? site.target : null) },
      secrets: { reviewUser: USER, reviewPassword: PASSWORD },
      isActive: () => true,
    }]));
    server = startIntegrationServer({ runtimes, worker: {}, log: (line) => logs.push(line) });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${server.address().port}`;
  });

  after(() => new Promise((resolve) => server?.close(resolve)));

  const review = (site) => fetch(`${origin}/review/${site.target.targetId}/p`, { headers: AUTH });
  const componentLinks = (html) => [...html.matchAll(/<link [^>]*data-component-css="([^"]+)">/g)].map((m) => m[0]);

  test('a readable descriptor: only the css:true component is linked, before the loader', async () => {
    const res = await review(sites.ok);
    assert.equal(res.status, 200);
    const html = await res.text();
    const base = `/review/${sites.ok.target.targetId}/code/${sites.ok.cd}/`;
    assert.deepEqual(componentLinks(html), [`<link rel="stylesheet" href="${base}components/hero/hero.css" data-component-css="hero">`]);
    assert.ok(html.indexOf('styles/styles.css') < html.indexOf('data-component-css') && html.indexOf('data-component-css') < html.indexOf('scripts/components.js'));
  });

  test('authenticated review serves public code only', async () => {
    const { cd, target } = sites.ok;
    const get = (path) => fetch(`${origin}/review/${target.targetId}/${path}`, { headers: AUTH });
    assert.equal((await get(`code/${cd}/styles/styles.css`)).status, 200);
    for (const route of [`code-releases/${cd}.json`, `code/${cd}/site_settings`, `code/${cd}/site.yaml`]) {
      assert.equal((await get(route)).status, 404, route);
    }
    assert.doesNotMatch(await (await review(sites.ok)).text(), /private source|private option|site_settings/);
  });

  for (const name of ['missing', 'invalid']) {
    test(`descriptor ${name}: 200 without component links, logged once`, async () => {
      for (let i = 0; i < 2; i += 1) {
        const res = await review(sites[name]);
        assert.equal(res.status, 200);
        const html = await res.text();
        assert.deepEqual(componentLinks(html), []);
        assert.match(html, /<main>\n<section data-component="hero"/);
      }
      assert.equal(logs.filter((line) => line.includes(sites[name].cd)).length, 1, logs.join('\n'));
    });
  }
});
