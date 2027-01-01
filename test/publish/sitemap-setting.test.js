// `sitemap` in site.yaml: the line and the names of its parts are checked, and preparing code says when the line will
// show nothing. The live origin is pinned on every operation.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, test } from 'node:test';

import { publicOrigin } from '@foliwake/release-formats/discovery';
import { isSitemapShaped, sitemapTargetProblem } from '@foliwake/release-formats/query';
import { DEFAULT_SITE_CONFIG, SITE_FILE, parseSiteConfig } from '@foliwake/release-formats/site-config';
import {
  SITEMAP_PARTS_LIMIT,
  sitemapPartPath,
  sitemapSettingTargetProblem,
} from '@foliwake/release-formats/sitemap-setting';
import { readSiteCode } from '../../dist/content/site-code.js';
import { readCodeSiteConfig, verifyCodeArtifact } from '../../dist/publish/code.js';
import { codeFileKey, codeReleaseId, codeReleaseKey } from '../../dist/publish/records.js';
import { canonicalBytes, digestBytes } from '../../dist/shared/canonical.js';
import { createSiteContext } from '../../dist/sites/context.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { liveUrlOrigin } from '../../packages/origin/dist/live-delivery.js';
import { cleanupAll, commitCode, git, helpPage, live, makeWorkspace, open, readJson, writeContent } from './helpers.js';
import { makeProject } from './sites-helpers.js';

after(cleanupAll);

const parse = (text) => parseSiteConfig(Buffer.from(`version: 1\n${text}`));

async function siteWorkspace(text) {
  const ws = await makeWorkspace();
  await writeFile(path.join(ws, SITE_FILE), text);
  git(ws, 'add', SITE_FILE);
  commitCode(ws, 'site settings');
  return ws;
}

test('`sitemap: true` means /sitemap.xml, a target names another path, no line changes nothing', () => {
  assert.deepEqual(parse('sitemap: true\n').config.sitemap, { target: '/sitemap.xml' });
  assert.deepEqual(parse('sitemap: { target: /news/sitemap.xml }\n').config.sitemap, { target: '/news/sitemap.xml' });
  assert.deepEqual(parse('').config, DEFAULT_SITE_CONFIG);
  assert.equal(Object.hasOwn(parse('').config, 'sitemap'), false);
});

test('any other value is refused with its position and what is allowed', () => {
  for (const [line, expected] of [
    ['sitemap: false', /line 2, column 10: sitemap must be `true` or a mapping with `target`/],
    ['sitemap: "true"', /sitemap must be `true`/],
    ['sitemap:', /sitemap must be `true`/],
    ['sitemap: /sitemap.xml', /sitemap must be `true`/],
    ['sitemap: [/sitemap.xml]', /sitemap must be `true`/],
    ['sitemap: {}', /names no `target`; write `sitemap: true`/],
    ['sitemap: { source: default }', /sitemap: unknown key "source"; allowed: target/],
    ['sitemap: { target: 5 }', /sitemap\.target 5 must be a path ending in \.xml/],
    ['sitemap: { target: }', /sitemap\.target null must be a path/],
    ['sitemap: { target: /sitemap.json }', /must end in \.xml/],
    ['sitemap: { target: sitemap.xml }', /absolute path/],
    ['sitemap: { target: /News/sitemap.xml }', /normalised path/],
    ['sitemap: { target: /media/sitemap.xml }', /reserved prefix \/media/],
  ]) {
    const { config, problems } = parse(`${line}\n`);
    assert.equal(config, undefined, line);
    assert.equal(problems.length, 1, `${line}: ${problems.join('; ')}`);
    assert.match(problems[0], expected, line);
  }
});

test('parts are numbered beside the target, and every part of an accepted target is a served address', () => {
  assert.equal(sitemapPartPath('/sitemap.xml', 1), '/sitemap-1.xml');
  assert.equal(sitemapPartPath('/news/map.xml', 12), '/news/map-12.xml');
  for (const number of [0, -1, 1.5, SITEMAP_PARTS_LIMIT + 1]) {
    assert.throws(() => sitemapPartPath('/sitemap.xml', number), RangeError);
  }
  const ofLength = (length) => `/${'a'.repeat(length - '/.xml'.length)}.xml`;
  const longest = ofLength(194);
  assert.equal(sitemapSettingTargetProblem(longest), null);
  for (const number of [1, 9999, SITEMAP_PARTS_LIMIT]) {
    assert.ok(isSitemapShaped(sitemapPartPath(longest, number)), String(number));
  }
  assert.match(sitemapSettingTargetProblem(ofLength(195)), /is too long: its part .*-50000\.xml" is longer than 200/);
  assert.match(sitemapSettingTargetProblem(ofLength(201)), /^is longer than 200 characters$/);
});

test('a target that delivery takes for a file under an asset prefix is refused, in site.yaml only', () => {
  for (const target of ['/news/_fw/media/map.xml', '/_fw/code/v1/map.xml']) {
    assert.match(sitemapSettingTargetProblem(target), /served under an asset prefix/, target);
    assert.match(parse(`sitemap: { target: ${target} }\n`).problems[0], /served under an asset prefix/);
    assert.equal(sitemapTargetProblem(target), null, 'the target of query.yaml is checked as before');
  }
  for (const target of ['/news/_fw/map.xml', '/news/media/map.xml', '/_fw/codes/map.xml']) {
    assert.equal(sitemapSettingTargetProblem(target), null, target);
  }
});

test('code with the line is read and prepared, as the first release of a site too', async (t) => {
  const ws = await siteWorkspace('version: 1\nsitemap: true\n');
  assert.deepEqual((await readSiteCode(ws)).issues, []);
  const store = createMemoryStore();
  const publisher = await open(ws, store, { liveUrl: 'https://www.example.com' });
  t.after(() => publisher.close());
  assert.equal((await publisher.init({ requestedBy: 'test' })).state, 'committed');
  const prepared = await publisher.prepareCode({ requestedBy: 'test' });
  assert.deepEqual([prepared.state, prepared.warnings], ['done', undefined]);
});

test('preparing code says when the line will show nothing, and why', async (t) => {
  const cases = [
    [{}, null, /no live address/],
    [{ liveUrl: 'https://www.example.com', deliveryCeiling: { maxAssetBytes: 1 } }, null, /no access\.yaml/],
    [{ liveUrl: 'https://www.example.com' }, 'allow: ["/**"]\ndeny: ["/*.xml"]\n', /matches \/sitemap\.xml/],
  ];
  for (const [options, access, expected] of cases) {
    const ws = await siteWorkspace('version: 1\nsitemap: true\n');
    if (access !== null) {
      await writeFile(path.join(ws, 'access.yaml'), `version: 1\n${access}`);
      git(ws, 'add', 'access.yaml');
      commitCode(ws, 'rules');
    }
    const publisher = await open(ws, createMemoryStore(), options);
    t.after(() => publisher.close());
    const { state, warnings } = await publisher.prepareCode({ requestedBy: 'test' });
    assert.equal(state, 'done');
    assert.deepEqual(
      warnings.map(({ code, file, severity }) => [code, file, severity]),
      [['SITEMAP_NOT_SHOWN', SITE_FILE, 'warning']],
    );
    assert.match(warnings[0].message, expected);
  }
});

// The code release `cdId` with another site.yaml, as a later engine could have stored it.
async function storeWithSiteFile(store, cdId, text) {
  const record = await readJson(store, codeReleaseKey(cdId));
  const bytes = Buffer.from(text);
  delete record.site_settings;
  record.files[SITE_FILE] = digestBytes(bytes);
  const id = codeReleaseId(record);
  for (const file of Object.keys(record.files)) {
    const body = file === SITE_FILE ? bytes : (await store.get(codeFileKey(cdId, file))).body;
    await store.putCreateOnly(codeFileKey(id, file), body);
  }
  await store.putCreateOnly(codeReleaseKey(id), canonicalBytes(record), 'application/json');
  return id;
}

test('a stored code release that has the line is read, with its other settings', async (t) => {
  const ws = await siteWorkspace('version: 1\nauthoring: blocks-v3\n');
  const store = createMemoryStore();
  const publisher = await open(ws, store);
  t.after(() => publisher.close());
  const { codeRelease } = await publisher.prepareCode({ requestedBy: 'test' });
  const id = await storeWithSiteFile(store, codeRelease, 'version: 1\nauthoring: blocks-v3\nsitemap: true\n');
  assert.equal((await verifyCodeArtifact(store, id)).authoring, 'blocks-v3');
  assert.deepEqual((await readCodeSiteConfig(store, id)).sitemap, { target: '/sitemap.xml' });
});

test('the live origin follows the rule of the canonical link', () => {
  for (const address of ['https://Www.Example.com/', 'http://example.com:80', 'http://demo.localhost:8080']) {
    assert.equal(publicOrigin(address), liveUrlOrigin(address));
  }
  assert.equal(publicOrigin('https://Www.Example.com:443/'), 'https://www.example.com');
});

async function pinnedOrigins(options) {
  const ws = await makeWorkspace();
  const store = createMemoryStore();
  const intents = [];
  const publisher = await open(ws, store, { ...options, hooks: { beforeCas: (intent) => intents.push(intent) } });
  await publisher.init({ requestedBy: 'test' });
  publisher.close();
  assert.equal(intents.length, 1);
  return { intent: intents[0], sr: (await live(store)).sr };
}

test('an operation pins the live origin, http too; without an address it has no such field', async () => {
  const pinned = await pinnedOrigins({ liveUrl: 'http://Example.com:80/' });
  assert.equal(pinned.intent.live_origin, 'http://example.com');
  assert.equal(JSON.stringify(pinned.sr).includes('example.com'), false, 'no stored record has it');

  const none = await pinnedOrigins({});
  assert.equal(Object.hasOwn(none.intent, 'live_origin'), false);
});

test('a recovered operation keeps the live origin of its start, also when it is prepared again', async () => {
  const store = createMemoryStore();
  const ws = await makeWorkspace();
  let isArmed = false;
  const crash = () => {
    if (isArmed) throw new Error('simulated crash');
  };
  const first = await open(ws, store, { liveUrl: 'https://old.example.com', hooks: { beforeCas: crash } });
  await first.init({ requestedBy: 'test' });
  await writeContent(ws, 'help.md', helpPage('Help, changed.'));
  isArmed = true;
  await assert.rejects(first.publish({ pages: ['help'] }), /simulated crash/);
  first.close();

  // Another state directory publishes meanwhile, so the recovered write is lost and prepared again.
  const other = await makeWorkspace();
  const second = await open(other, store, { dbPath: path.join(other, '.foliwake', 'other.sqlite') });
  assert.equal((await second.publish({ pages: ['home'] })).state, 'committed');
  second.close();

  const intents = [];
  const hooks = { beforeCas: (intent) => intents.push(intent) };
  const restarted = await open(ws, store, { liveUrl: 'https://new.example.com', hooks });
  const { operations } = await restarted.recover();
  restarted.close();
  assert.equal(operations.find(({ kind }) => kind === 'content_publish').state, 'committed');
  assert.deepEqual(
    intents.map(({ kind, live_origin: origin }) => [kind, origin]),
    [['content_publish', 'https://old.example.com']],
  );
});

test('a site gives its publisher the address of its own configuration', async (t) => {
  const project = await makeProject({ ids: ['a'] });
  t.after(() => project.cleanup());
  const site = { ...project.site('a'), liveUrl: 'https://www.example.com' };
  const context = await createSiteContext(site, { store: createMemoryStore() });
  t.after(() => context.close());
  await context.checkBinding({ intent: 'init' });
  const intents = [];
  const publisher = await context.openPublisher({ hooks: { beforeCas: (intent) => intents.push(intent) } });
  await publisher.init({ requestedBy: 'test' });
  assert.equal(intents[0].live_origin, 'https://www.example.com');
});
