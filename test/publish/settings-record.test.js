import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, test } from 'node:test';

import { DEFAULT_SITE_CONFIG, parseSiteConfig } from '@foliwake/release-formats/site-config';
import { assetKeyOf } from '@foliwake/origin/asset-urls';
import { readSiteCode } from '../../dist/content/site-code.js';
import { readPreviewRelease } from '../../dist/integration/release.js';
import { readSitemapSetting } from '../../dist/operations/release-diff/code-facts.js';
import { readCodeSiteConfig, verifyCodeArtifact } from '../../dist/publish/code.js';
import { compilationCodeReader } from '../../dist/publish/compilation-code.js';
import { codeFileKey, codeReleaseId, codeReleaseKey } from '../../dist/publish/records.js';
import { canonicalBytes, digestBytes, sha256Hex } from '../../dist/shared/canonical.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { BOTH, nodeOrigin } from './delivery-origins.js';
import { cleanupAll, commitCode, git, live, makeWorkspace, open, readJson, setup } from './helpers.js';

after(cleanupAll);

const SOURCE = `version: 1
delivery: { assetPrefix: /news/_fw, csp: strict }
links: { external: [/shop/**] }
authoring: blocks-v3
pageImage: first
head: { fields: [topic], siteName: News, themeColor: { dark: "#abc" } }
chrome: { footer: /footer }
languages: { folders: { /: en, /de: de }, default: en }
sitemap: true
redirects: { from: [{ path: moves.csv }] }
`;
const CONFIG = parseSiteConfig(Buffer.from(SOURCE)).config;

// Keep this release as text at its original ID. Rebuilding it with today's source parser would
// let a stricter shared rule change both sides of the test. No captured YAML is available here.
const LEVEL_ONE = new URL('../fixtures/site-settings-level-1.json', import.meta.url);

test('the stored level 1 release still decodes to every saved setting', async () => {
  const store = createMemoryStore();
  const bytes = await readFile(LEVEL_ONE);
  const id = 'cd_cb9d89f98c8d00c51911470a508287bdf680352f67beb96b28e16bbf47c6b639';
  await store.putCreateOnly(codeReleaseKey(id), bytes, 'application/json');
  assert.deepEqual(await readCodeSiteConfig(store, id), JSON.parse(bytes).site_settings.config);
});

// These examples keep their original sizes even if a source limit changes.
function levelOneLimits() {
  const codes = [
    'aa ab ae af ak am an ar as av ay az ba be bg bh bi bm bn bo br bs ca ce ch',
    'co cr cs cu cv cy da de dv dz ee el en eo es et eu fa ff fi fj fo fr fy ga',
    'gd gl gn gu gv ha he hi ho hr ht hu hy hz ia id ie ig ii ik io is it iu ja',
    'jv ka kg ki kj kk kl km kn ko kr ks ku kv kw ky la lb lg li ln lo lt lu lv',
  ];
  const folders = codes
    .join(' ')
    .split(' ')
    .map((language) => ({
      folder: `/${language}`,
      audience: { tag: language, language, script: null },
    }));
  assert.equal(folders.length, 100);
  return {
    delivery: { csp: 'off', assetPrefix: `/_${'a'.repeat(98)}` },
    externalLinks: Array.from({ length: 200 }, (_, i) => `/${String(i).padStart(199, 'a')}`),
    headFields: Array.from({ length: 32 }, (_, i) => `topic_${i}`),
    head: { siteName: 'a'.repeat(100), image: `styles/${'a'.repeat(189)}.jpg`, themeColor: '#abc' },
    chrome: { header: `/${'a'.repeat(199)}` },
    languages: { at: 'start', folders, default: null },
    sitemap: { target: `/${'a'.repeat(189)}.xml` },
    redirects: Array.from({ length: 32 }, (_, i) => ({
      source: 'a'.repeat(40),
      path: String(i).padStart(512, 'a'),
      tab: 'a'.repeat(100),
    })),
  };
}

test('level 1 still accepts the original choices and limits independently of source validation', async () => {
  const store = createMemoryStore();
  const record = JSON.parse(await readFile(LEVEL_ONE, 'utf8'));
  const variants = [
    { authoring: 'blocks-v2', ...levelOneLimits() },
    { authoring: 'blocks-v3' },
    { authoring: null, pageImage: null, delivery: { assetPrefix: null, csp: 'off' } },
  ];
  for (const variant of variants) {
    const config = { ...record.site_settings.config, ...variant };
    const value = { ...record, site_settings: { ...record.site_settings, config } };
    assert.deepEqual(await readCodeSiteConfig(store, codeReleaseId(value), value), config);
  }
});

test('preparation keeps all checked values and produces a stable ID, even with defaults', async (t) => {
  const { ws, init, store, publisher } = await setup();
  t.after(() => publisher.close());
  const first = await readJson(store, codeReleaseKey(init.codeRelease));
  assert.deepEqual(first.site_settings, { version: 1, min_reader: 1, config: DEFAULT_SITE_CONFIG });
  const { site_settings, ...legacy } = first;
  assert.notEqual(codeReleaseId(legacy), init.codeRelease);
  assert.equal((await publisher.prepareCode()).codeRelease, init.codeRelease);
  await writeFile(path.join(ws, 'site.yaml'), SOURCE);
  git(ws, 'add', 'site.yaml');
  commitCode(ws);
  const prepared = await publisher.prepareCode();
  assert.equal(prepared.state, 'done', JSON.stringify(prepared));
  const id = prepared.codeRelease;
  const record = await readJson(store, codeReleaseKey(id));
  assert.deepEqual(record.site_settings, { version: 1, min_reader: 1, config: CONFIG });
  assert.equal(record.files['site.yaml'], digestBytes(Buffer.from(SOURCE)));
  assert.equal(codeReleaseId(record), id);
  assert.equal((await publisher.prepareCode()).codeRelease, id);
  const shell = await readJson(store, codeFileKey(id, record.shell));
  assert.deepEqual(shell.languages, CONFIG.languages);
  assert.deepEqual(shell.head, CONFIG.head);
  assert.deepEqual(shell.chrome, CONFIG.chrome);
  assert.deepEqual(shell.page_fields, CONFIG.headFields);
  assert.equal(shell.site_settings, undefined);
});

test('a misspelled setting is refused by the working tree reader and preparation', async (t) => {
  const ws = await makeWorkspace();
  await writeFile(path.join(ws, 'site.yaml'), 'version: 1\ndelivery: { cspp: strict }\n');
  git(ws, 'add', 'site.yaml');
  commitCode(ws);
  const publisher = await open(ws, createMemoryStore());
  t.after(() => publisher.close());
  const { issues } = await readSiteCode(ws);
  assert.equal(issues[0].file, 'site.yaml');
  assert.match(issues[0].message, /unknown key "cspp"/);
  const refused = await publisher.prepareCode();
  assert.equal(refused.code, 'CODE_RELEASE_INVALID');
  assert.match(refused.message, /site\.yaml.*unknown key "cspp"/);
});

const marker = 'private-option-123';
const future = {
  version: 1,
  min_reader: 1,
  extra: marker,
  config: { ...CONFIG, future: marker, delivery: { ...CONFIG.delivery, future: true } },
};

async function put(store, key, body) {
  const current = await store.get(key);
  if (current.status === 'missing') return store.putCreateOnly(key, body);
  const result = await store.putIfMatch(key, body, current.token);
  assert.equal(result.status, 'ok');
}

// A later writer knows another source key. The current strict parser would reject its captured bytes.
async function storedVariant(t, settings = future) {
  const { store, publisher } = await setup();
  t.after(() => publisher.close());
  const published = await publisher.publish({ pages: ['home', 'questions', 'help'] });
  assert.equal(published.state, 'committed', JSON.stringify(published));
  const { ref, sr } = await live(store);
  const record = await readJson(store, codeReleaseKey(sr.code_release));
  record.site_settings = settings;
  const source = Buffer.from(`${SOURCE}future: ${marker}\n`);
  assert.match(parseSiteConfig(source).problems.join(' '), /unknown key/);
  const access = Buffer.from('version: 1\nallow: ["/**"]\n');
  record.files['access.yaml'] = digestBytes(access);
  record.files['site.yaml'] = digestBytes(source);
  const id = codeReleaseId(record);
  const replacement = { 'site.yaml': source, 'access.yaml': access };
  for (const file of Object.keys(record.files)) {
    const body = replacement[file] ?? (await store.get(codeFileKey(sr.code_release, file))).body;
    await put(store, codeFileKey(id, file), body);
  }
  await put(store, codeReleaseKey(id), canonicalBytes(record));
  await put(store, `site-releases/${ref.site_release}.json`, canonicalBytes({ ...sr, code_release: id }));
  const preview = { ...sr, channel: 'preview', code_release: id };
  await put(store, 'refs/preview.json', canonicalBytes({ ...ref, channel: 'preview' }));
  await put(store, `preview/site-releases/${ref.site_release}.json`, canonicalBytes(preview));
  const content = await store.get(`content-releases/${sr.content_release}.json`);
  await put(store, `preview/content-releases/${sr.content_release}.json`, content.body);
  return { store, record, id, preview: ref.site_release };
}

test('compilation, release comparison and full verification agree and keep file integrity checks', async (t) => {
  const { store, id } = await storedVariant(t);
  const code = compilationCodeReader(store, (key) => readJson(store, key));
  const key = codeFileKey(id, 'site.yaml');
  const from = store.log.length;
  assert.deepEqual(await readCodeSiteConfig(store, id), CONFIG);
  assert.deepEqual(await code.externalLinksOf(id), CONFIG.externalLinks);
  assert.deepEqual(await code.redirectsOf(id), CONFIG.redirects);
  assert.deepEqual(await code.languagesOf(id), CONFIG.languages);
  assert.deepEqual(await readSitemapSetting(store, id), CONFIG.sitemap);
  assert.ok(store.log.slice(from).every(([, read]) => read !== key));
  assert.deepEqual((await verifyCodeArtifact(store, id)).sitemap, CONFIG.sitemap);
  await put(store, key, Buffer.from('version: 1\n'));
  await assert.rejects(verifyCodeArtifact(store, id, { reuse: false }), /site\.yaml.*digest/);
});

for (const [name, start] of BOTH) {
  test(`${name} ignores optional additions and serves neither source nor record`, async (t) => {
    const { store, id, record } = await storedVariant(t);
    const from = store.log.length;
    const { ask, logged } = await start(t, store);
    const res = await ask('/');
    assert.equal(res.status, 200, logged.join('\n'));
    assert.ok(res.headers.get('content-security-policy'));
    assert.ok(res.text.includes(`/news/_fw/code/${id}/`));
    assert.ok(!res.text.includes(marker));
    assert.equal((await ask(`/code/${id}/styles/styles.css`)).status, 200);
    for (const prefix of ['', '/news/_fw']) {
      for (const file of ['site.yaml', 'site_settings', 'site_settings.json']) {
        const route = `${prefix}/code/${id}/${file}`;
        if (file === 'site.yaml') assert.equal(assetKeyOf(route), null);
        assert.equal((await ask(route)).status, 404, route);
      }
    }
    assert.equal((await ask(`/${codeReleaseKey(id)}`)).status, 404);
    assert.ok(store.log.slice(from).every(([, key]) => key !== codeFileKey(id, 'site.yaml')));
    for (const file of Object.keys(record.files)) {
      if (file === 'site.yaml') continue;
      const body = (await store.get(codeFileKey(id, file))).body;
      assert.ok(!body.includes(marker) && !body.includes('site_settings'), file);
    }
  });

  test(`${name} rejects a higher required reader and names the record`, async (t) => {
    const { store, id } = await storedVariant(t, { ...future, min_reader: 3 });
    const { ask, logged } = await start(t, store);
    assert.equal((await ask('/')).status, 503);
    assert.ok(
      logged.some((line) => line.includes(id) && line.includes('site_settings.min_reader')),
      logged.join('\n'),
    );
  });
}

test('a broken member at its own ID stops preview, review, compilation and verification', async (t) => {
  const { store, id, preview } = await storedVariant(t, null);
  const { ask, logged } = await nodeOrigin(t, store, { channel: 'preview', liveUrl: null });
  assert.equal((await ask('/')).status, 503, logged.join('\n'));
  assert.ok(
    logged.some((line) => line.includes('site_settings')),
    logged.join('\n'),
  );
  await assert.rejects(readPreviewRelease(store, preview), /site_settings/);
  const reader = compilationCodeReader(store, (key) => readJson(store, key));
  await assert.rejects(reader.policyOf(id), /site_settings/);
  await assert.rejects(readSitemapSetting(store, id), /site_settings/);
  await assert.rejects(verifyCodeArtifact(store, id), /site_settings/);
});

test('removing the member or altering even an ignored field under the same ID is damage', async (t) => {
  const { store, id, record } = await storedVariant(t);
  const { site_settings, ...stripped } = record;
  for (const value of [stripped, { ...record, site_settings: { ...site_settings, extra: 'changed' } }]) {
    await put(store, codeReleaseKey(id), canonicalBytes(value));
    const { ask, logged } = await nodeOrigin(t, store);
    assert.equal((await ask('/')).status, 503);
    assert.ok(logged.some((line) => line.includes(id) && line.includes('site_settings')));
    await assert.rejects(readCodeSiteConfig(store, id), /hash.*site_settings/);
    await assert.rejects(verifyCodeArtifact(store, id), /hash.*site_settings/);
  }
  const missing = {
    get: (key) => (key === codeReleaseKey(id) ? { status: 'missing' } : store.get(key)),
  };
  const { ask, logged } = await nodeOrigin(t, missing);
  assert.equal((await ask('/')).status, 503);
  assert.ok(logged.some((line) => line.includes(codeReleaseKey(id)) && line.includes('missing')));
  await assert.rejects(readCodeSiteConfig(missing, id), { code: 'CODE_RELEASE_NOT_PREPARED' });
});

test('even at its correct ID a broken member cannot fall back to valid source or defaults', async (t) => {
  const { store, publisher, init } = await setup();
  t.after(() => publisher.close());
  const base = await readJson(store, codeReleaseKey(init.codeRelease));
  const changed = (change) => ({ ...future, config: { ...CONFIG, ...change } });
  const invalid = [
    null,
    [],
    {},
    { ...future, version: 2 },
    { ...future, min_reader: 0 },
    { version: 1, min_reader: 1 },
    { ...future, config: {} },
    changed({ delivery: { csp: 'strict' } }),
    changed({ delivery: { ...CONFIG.delivery, csp: 'bad' } }),
    changed({ headFields: ['a', 'a'] }),
    changed({ head: { themeColor: { dark: 'bad' } } }),
    changed({ authoring: 'unknown' }),
    changed({ pageImage: false }),
    changed({ externalLinks: [false] }),
    changed({ languages: { ...CONFIG.languages, default: 'fr' } }),
    changed({ redirects: [{}] }),
    changed({ sitemap: {} }),
    changed({ blocks: {} }),
    changed({ chrome: { header: '/' } }),
    changed({ readers: {} }),
    changed({ readers: { right: 'Club' } }),
  ];
  for (const site_settings of invalid) {
    const record = { ...base, site_settings };
    const id = codeReleaseId(record);
    const refusal = { code: 'CODE_RELEASE_INVALID', message: /site_settings/ };
    await assert.rejects(readCodeSiteConfig(store, id, record), refusal);
  }
});

test('the recorded legacy page keeps its exact bytes and ETag', async (t) => {
  const load = async (file) => JSON.parse(await readFile(new URL(`../origin-golden/${file}.json`, import.meta.url)));
  const expected = (await load('golden'))['live, plain']['/ [GET]'];
  const store = createMemoryStore();
  for (const [key, object] of Object.entries(await load('store'))) {
    const bytes = Buffer.from(object.base64, 'base64');
    if (key.startsWith('code-releases/')) assert.ok(!Object.hasOwn(JSON.parse(bytes), 'site_settings'));
    await store.putCreateOnly(key, bytes, object.contentType);
  }
  const { ask } = await nodeOrigin(t, store, { liveUrl: null });
  const page = await ask('/');
  assert.equal(page.status, 200);
  assert.equal(sha256Hex(Buffer.from(page.text)), expected.bodySha256);
  assert.equal(page.headers.get('etag'), expected.headers.etag);
});
