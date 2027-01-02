// `readers` in site.yaml: the right of a site's closed blocks, and the reader level 2 of code that has it.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, test } from 'node:test';
import { pathToFileURL } from 'node:url';

import { DEFAULT_SITE_CONFIG, parseSiteConfig } from '@foliwake/release-formats/site-config';
import { setSettingsLevelsForTest, verifiedCodeSettings } from '@foliwake/release-formats/site-settings';
import { createFilesystemStore } from '@foliwake/versioned-repository/store/filesystem';
import { createCliRuntime } from '../../dist/cli/core-runtime.js';
import { readCodeSiteConfig } from '../../dist/publish/code.js';
import { compilationCodeReader } from '../../dist/publish/compilation-code.js';
import { codeReleaseId, codeReleaseKey } from '../../dist/publish/records.js';
import { startOnePortServer } from '../../dist/server/one-port/server.js';
import { serverSettings } from '../../dist/server/one-port/settings.js';
import { createSiteContext } from '../../dist/sites/context.js';
import { settingsDelivery } from '../../dist/sites/redirect-delivery.js';
import { nodeOrigin, workerOrigin } from './delivery-origins.js';
import { cleanupAll, commitCode, git, makeWorkspace, open, readJson, setup } from './helpers.js';
import { done, inventory } from './settings-listener.js';

after(cleanupAll);

const READERS = 'version: 1\nreaders:\n  right: club.read\n';
const CLUB = { right: 'club.read' };
const parse = (text) => parseSiteConfig(Buffer.from(text));

async function commitReaders(ws) {
  await writeFile(path.join(ws, 'site.yaml'), READERS);
  git(ws, 'add', 'site.yaml');
  commitCode(ws, 'readers');
}

/** A publisher whose installation answers that every listener has level 2. */
async function readySite(t) {
  const site = await setup({ purger: null, settingsDelivery: async () => null });
  t.after(() => site.publisher.close());
  return site;
}

test('`readers` names one right; without the key a site has none', () => {
  assert.deepEqual(parse(READERS).config.readers, CLUB);
  assert.equal(Object.hasOwn(parse('version: 1\n').config, 'readers'), false);
});

test('any other value is refused, naming the place', () => {
  for (const [value, expected] of [
    ['', /readers must be a mapping/],
    [' club.read', /readers must be a mapping/],
    [' [club.read]', /readers must be a mapping/],
    [' {}', /readers\.right must be a name of lower-case words.*found null/],
    [' { right: Club.Read }', /readers\.right .*found "Club\.Read"/],
    [' { right: club..read }', /readers\.right/],
    [' { right: "!club.read" }', /readers\.right/],
    [' { right: [club.read, club.gold] }', /readers\.right/],
    [` { right: ${'a'.repeat(65)} }`, /at most 64 characters/],
    [' { rights: [club.read] }', /readers: unknown key "rights"; allowed: right/],
  ]) {
    const { config, problems } = parse(`version: 1\nreaders:${value}\n`);
    assert.equal(config, undefined, value);
    assert.match(problems.join('\n'), expected, value);
    assert.match(problems[0], /^line 2/, value);
  }
});

test('a record that has `readers` and names a lower level is invalid', () => {
  const read = (level) => {
    const config = { ...DEFAULT_SITE_CONFIG, readers: CLUB };
    const record = { schema: 'code-release/1', files: {}, site_settings: { version: 1, min_reader: level, config } };
    return verifiedCodeSettings(codeReleaseId(record), record, (message) => new Error(message));
  };
  assert.deepEqual(read(2).settings.readers, CLUB);
  assert.throws(() => read(1), /invalid site_settings\.min_reader/);
});

test('code with `readers` asks for level 2 and is compiled with the right; other code stays as it was', async (t) => {
  const { ws, store, publisher, init } = await readySite(t);
  const before = await readJson(store, codeReleaseKey(init.codeRelease));
  assert.deepEqual(before.site_settings, { version: 1, min_reader: 1, config: DEFAULT_SITE_CONFIG });

  await commitReaders(ws);
  const { codeRelease } = done(await publisher.prepareCode());
  const record = await readJson(store, codeReleaseKey(codeRelease));
  assert.equal(codeReleaseId(record), codeRelease);
  const config = { ...DEFAULT_SITE_CONFIG, readers: CLUB };
  assert.deepEqual(record.site_settings, { version: 1, min_reader: 2, config });
  assert.deepEqual(await readCodeSiteConfig(store, codeRelease), config);

  const code = compilationCodeReader(store, (key) => readJson(store, key));
  assert.deepEqual(await code.policyOf(codeRelease), { authoring: null, pageImage: null, readers: CLUB });
  assert.deepEqual(await code.policyOf(init.codeRelease), { authoring: null, pageImage: null });
});

test('code may add `readers` over live pages without a rebuild', async (t) => {
  const { ws, publisher } = await readySite(t);
  done(await publisher.publish({ pages: ['home'] }));
  await commitReaders(ws);
  const { codeRelease } = done(await publisher.prepareCode());
  done(await publisher.promoteCode({ codeRelease }));
});

test('a listener of level 1 refuses the release; one of level 2 serves it', async (t) => {
  const { ws, store, publisher } = await readySite(t);
  done(await publisher.publish({ pages: ['home'] }));
  await commitReaders(ws);
  const { codeRelease } = done(await publisher.prepareCode());
  done(await publisher.promoteCode({ codeRelease }));

  const current = await nodeOrigin(t, store);
  assert.equal((await current.ask('/')).status, 200, current.logged.join('\n'));
  t.after(setSettingsLevelsForTest(1, 1));
  const old = await nodeOrigin(t, store);
  assert.equal((await old.ask('/')).status, 503);
  assert.match(old.logged.join('\n'), /requires level 2.*supports level 1/);
});

test('a listener with a response cache has level 1: nothing goes live through it, and it serves nothing', async (t) => {
  const { ws, store, publisher, init } = await readySite(t);
  const shared = await workerOrigin(t, store);
  inventory(t)({ live: [`http://127.0.0.1:${shared.port}`] });
  await commitReaders(ws);
  const { codeRelease } = done(await publisher.prepareCode());

  const settings = { settingsDelivery: settingsDelivery({ id: 'local', cache: {} }), purger: null };
  const guarded = await open(ws, store, { ...settings, dbPath: path.join(ws, '.foliwake', 'guarded.sqlite') });
  t.after(() => guarded.close());
  const sourceRevision = `git:${git(ws, 'rev-parse', 'HEAD')}`;
  const refused = await guarded.promoteCode({ codeRelease, sourceRevision });
  assert.equal(refused.code, 'CODE_SETTINGS_UNSUPPORTED', JSON.stringify(refused));
  assert.match(refused.message, /reader level 2.*reported level 1/);
  assert.equal((await readJson(store, 'refs/live.json')).site_release, init.siteRelease);

  done(await publisher.promoteCode({ codeRelease }));
  done(await publisher.publish({ pages: ['home'] }));
  assert.equal((await shared.ask('/')).status, 503);
  assert.match(shared.logged.join('\n'), /requires level 2.*supports level 1/);
});

test('the very first code release of a site may ask for level 2 when its own server runs', async (t) => {
  delete process.env.FOLIWAKE_REDIRECT_ORIGINS;
  const dataDir = await makeWorkspace({ git: false, content: false });
  const codeRoot = await makeWorkspace();
  await commitReaders(codeRoot);
  const settings = serverSettings({ FOLIWAKE_PUBLIC_ORIGIN: 'http://admin.example.com' }, { dataDir, port: 0 });
  const configFile = path.join(dataDir, 'foliwake.config.json');
  const storage = path.join(dataDir, 'storage');
  await mkdir(path.join(storage, 'club'), { recursive: true, mode: 0o700 });
  const entry = {
    id: 'local',
    code: { root: codeRoot, repository: null },
    sources: [
      { id: 'content', plugin: 'local-markdown', owns: ['/'], settings: { root: path.join(codeRoot, 'content') } },
    ],
    storage: { endpoint: pathToFileURL(storage).href, bucket: 'club' },
    stateDir: './state',
    liveHosts: ['club.example.com'],
    previewBaseHost: `club.${settings.previewDomain}`,
  };
  await writeFile(configFile, JSON.stringify({ version: 1, sites: [entry] }));
  const runtime = createCliRuntime({ configFile, contentFolder: null, debug: false });
  const store = createFilesystemStore({ root: path.join(storage, 'club') });
  t.after(() => store.close());
  const context = await createSiteContext(await runtime.siteSettings('local'), { store, purger: null });
  t.after(() => context.close());
  const publisher = await context.openPublisher({ requireBinding: false });

  const alone = await publisher.init();
  assert.equal(alone.code, 'CODE_SETTINGS_UNSUPPORTED', JSON.stringify(alone));
  assert.match(alone.message, /No live listener/);

  const server = await startOnePortServer({ settings, configFile, runtime, log() {} });
  t.after(() => server.close());
  const { codeRelease } = done(await publisher.init());
  const record = await readJson(store, codeReleaseKey(codeRelease));
  assert.equal(record.site_settings.min_reader, 2);
  done(await publisher.preview());
});
