// Descriptor and configuration: the engine validators and settings-schema
// checks (foliwake/plugin-testing, via helpers.js) and the plugin's pure semantic validation.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { PLUGIN_API_VERSION } from 'foliwake/plugin-api';

import { createPlugin, descriptor } from './installed.js';
import { DOC_GUIDE, FOLDER, guideSettings, ok, schema, validators as v } from './helpers.js';

const { parseObjectSchema, validateSettings } = schema;

test('descriptor passes the engine descriptor validator', () => {
  assert.equal(PLUGIN_API_VERSION, 1);
  const checked = ok(v.validateDescriptor(descriptor), 'descriptor');
  assert.equal(checked.id, 'google-docs');
  assert.equal(checked.capabilities.readMode, 'observed-current');
  assert.deepEqual(checked.capabilities.originKinds, ['element']);
  assert.equal(checked.capabilities.media, true);
  assert.equal(checked.capabilities.preservesLayout, false);
  assert.deepEqual(checked.credentialSchema.map((c) => c.name), ['serviceAccountKey', 'oauthClientId', 'oauthClientSecret', 'oauthRefreshToken']);
  assert.equal(createPlugin().descriptor, descriptor);
});

test('configSchema is accepted by the engine schema parser', () => {
  const parsed = parseObjectSchema(descriptor.configSchema);
  assert.deepEqual(parsed.problems, []);
  assert.ok(parsed.schema);
});

const engineCheck = (settings) => validateSettings(/** @type {any} */ (parseObjectSchema(descriptor.configSchema).schema), settings, { configDir: '/config' });

test('valid settings pass the engine schema check and validateConfig', () => {
  const plugin = createPlugin();
  for (const settings of [
    guideSettings(),
    { auth: 'oauth-refresh-token', pages: [{ documentId: DOC_GUIDE, path: '/' }] },
    { auth: 'oauth-refresh-token', pages: [{ documentId: DOC_GUIDE, path: '/lessons/plant_watering' }] },
    { auth: 'service-account', folderId: FOLDER, unmappedDocuments: 'ignore', pages: [{ documentId: DOC_GUIDE, tabId: 't.0', path: '/a', title: 'A', description: 'd', lang: 'ru' }, { documentId: DOC_GUIDE, tabId: 't.x1', path: '/b' }] },
  ]) {
    const engine = engineCheck(settings);
    assert.equal(engine.ok, true, JSON.stringify(engine));
    ok(v.validateConfigValidation(plugin.validateConfig(settings)), 'validateConfig');
    assert.deepEqual(plugin.validateConfig(settings), { ok: true });
  }
});

test('the engine schema refuses unknown keys, bad enums and bad IDs', () => {
  assert.equal(engineCheck({ ...guideSettings(), token: 'x' }).ok, false);
  assert.equal(engineCheck({ ...guideSettings(), auth: 'api-key' }).ok, false);
  assert.equal(engineCheck({ ...guideSettings(), folderId: 'bad id!' }).ok, false);
  assert.equal(engineCheck({ auth: 'service-account' }).ok, false);
  assert.equal(engineCheck({ ...guideSettings(), pages: [{ documentId: DOC_GUIDE, path: '/x', extra: 1 }] }).ok, false);
});

test('validateConfig reports semantic problems per field, purely', () => {
  const plugin = createPlugin();
  const cases = [
    [{ auth: 'service-account', pages: [] }, 'pages'],
    [{ auth: 'service-account', pages: [{ documentId: DOC_GUIDE, path: '/Guides/Intro' }] }, 'pages[0].path'],
    [{ auth: 'service-account', pages: [{ documentId: DOC_GUIDE, path: '/a__b' }] }, 'pages[0].path'],
    [{ auth: 'service-account', pages: [{ documentId: DOC_GUIDE, path: '/media/x' }] }, 'pages[0].path'],
    [{ auth: 'service-account', pages: [{ documentId: DOC_GUIDE, path: '/a' }, { documentId: '1OtherDocDDDDDDDDDDDDDDDDDDDDDD', path: '/a' }] }, 'pages[1].path'],
    [{ auth: 'service-account', pages: [{ documentId: DOC_GUIDE, path: '/a' }, { documentId: DOC_GUIDE, path: '/b' }] }, 'pages[1]'],
    [{ auth: 'service-account', pages: [{ documentId: DOC_GUIDE, path: '/a' }, { documentId: DOC_GUIDE, tabId: 't.1', path: '/b' }] }, 'pages[1].tabId'],
    [{ auth: 'service-account', unmappedDocuments: 'ignore', pages: [{ documentId: DOC_GUIDE, path: '/a' }] }, 'unmappedDocuments'],
    [{ auth: 'service-account', pages: [{ documentId: DOC_GUIDE, path: '/a', lang: 'english language' }] }, 'pages[0].lang'],
    [{ auth: 'token', pages: [{ documentId: DOC_GUIDE, path: '/a' }] }, 'auth'],
  ];
  for (const [settings, field] of cases) {
    const result = ok(v.validateConfigValidation(plugin.validateConfig(settings)), 'validateConfig');
    assert.equal(result.ok, false, JSON.stringify(settings));
    assert.ok(result.ok === false && result.diagnostics.some((d) => d.field === field && d.code === 'SOURCE_CONFIG_INVALID'), `${field}: ${JSON.stringify(result)}`);
  }
});

test('create() needs no network or credentials; close() is idempotent', async () => {
  const plugin = createPlugin();
  // create() receives no fetch at all (SessionContext has none): it cannot touch the network.
  const session = await plugin.create(guideSettings(), { sourceId: 'guides', credentials: {}, logger: { info() {}, warn() {} } });
  for (const method of ['checkConnection', 'beginScan', 'listItems', 'readPage', 'readMedia', 'close']) assert.equal(typeof session[method], 'function');
  await session.close();
  await assert.rejects(session.beginScan({ kind: 'all' }, /** @type {any} */ ({})), /closed/);
  await session.close(); // idempotent
});
