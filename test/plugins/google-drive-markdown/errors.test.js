// Descriptor, settings validation, authentication and error mapping of the
// google-drive-markdown connector against the fake Drive. The mapping itself
// is the google-docs connector's (shared modules); these tests pin what a
// Drive Markdown source reports. No network, no real credentials.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { parseObjectSchema, validateSettings } from 'foliwake/plugin-testing';

import { DriveTree, FOLDER_MIME, PNG, ROOT, SCOPE, createPlugin, descriptor, googleError, json, makeOp, makeServiceAccount, ok, openSession, page, scanAll, settingsFor, validators } from './helpers.js';

const tree = () => new DriveTree({ 'intro.md': page('intro', 'Intro', '![x](images/x.png)'), 'images/x.png': PNG });
const settingsCtx = { configDir: '/site' };

describe('descriptor and settings', () => {
  test('the descriptor passes the engine validator; observed-current, file and document-element origins, layout preserved', () => {
    const checked = ok(validators.validateDescriptor(descriptor), 'descriptor');
    assert.equal(checked.id, 'google-drive-markdown');
    const base = { readMode: 'observed-current', media: true, originKinds: ['file', 'element'], preservesLayout: true };
    const optional = { concurrentReads: 4, dialects: ['blocks-v3'], scopedListing: true, tables: true };
    assert.deepEqual(checked.capabilities, { ...base, ...optional });
    assert.deepEqual(checked.credentialSchema.map((c) => c.name), ['serviceAccountKey', 'oauthClientId', 'oauthClientSecret', 'oauthRefreshToken']);
    const { schema, problems } = parseObjectSchema(descriptor.configSchema);
    assert.deepEqual(problems, []);
    assert.ok(schema);
  });

  const valid = [settingsFor(), settingsFor({ auth: 'oauth-refresh-token' }), settingsFor({ subfolder: 'site/ru' }), settingsFor({ subfolder: '/lessons/' }), settingsFor({ subfolder: '' })];
  const invalid = [
    [{ auth: 'service-account' }, 'folderId'],
    [settingsFor({ folderId: 'short' }), 'folderId'],
    [settingsFor({ folderId: "abc' or name contains 'x" }), 'folderId'],
    [settingsFor({ auth: 'api-key' }), 'auth'],
    [settingsFor({ subfolder: '../up' }), 'subfolder'],
    [settingsFor({ subfolder: 'a//b' }), 'subfolder'],
    [settingsFor({ subfolder: 'a\\b' }), 'subfolder'],
    [settingsFor({ pages: [] }), 'pages'],
  ];
  test('validateConfig: valid settings pass the engine schema and the plugin', () => {
    const plugin = createPlugin();
    const { schema } = parseObjectSchema(descriptor.configSchema);
    for (const s of valid) {
      assert.equal(validateSettings(schema, s, settingsCtx).ok, true, JSON.stringify(s));
      assert.deepEqual(plugin.validateConfig(s), { ok: true }, JSON.stringify(s));
    }
  });
  test('validateConfig: invalid settings are refused with a field diagnostic (by the engine schema or the plugin)', () => {
    const plugin = createPlugin();
    const { schema } = parseObjectSchema(descriptor.configSchema);
    for (const [s, field] of invalid) {
      const engine = validateSettings(schema, s, settingsCtx);
      const own = ok(validators.validateConfigValidation(plugin.validateConfig(s)), 'validateConfig');
      assert.equal(own.ok, false, JSON.stringify(s));
      assert.ok(own.diagnostics.some((d) => d.field === field && d.code === 'SOURCE_CONFIG_INVALID'), `${JSON.stringify(s)}: ${JSON.stringify(own.diagnostics)}`);
      if (field !== 'subfolder') assert.equal(engine.ok, false, `engine schema refuses ${JSON.stringify(s)}`);
    }
  });
  test('create() refuses invalid settings with SOURCE_CONFIG_INVALID and makes no request', async () => {
    await assert.rejects(createPlugin().create({ auth: 'service-account' }, { sourceId: 's', credentials: {}, logger: { info() {}, warn() {} } }), { code: 'SOURCE_CONFIG_INVALID' });
  });
});

describe('authentication', () => {
  test('service account: one RS256 assertion for exactly drive.readonly; the token and assertion are registered before use; nothing secret in logs', async () => {
    const t = tree();
    const { session, drive, sa, registered, sessionLogs } = await openSession({ tree: t });
    const { op, logs } = makeOp(drive.fetch);
    await scanAll(session, op);
    assert.equal(drive.requests.filter((r) => r.url === 'https://oauth2.googleapis.com/token').length, 1, 'one token for the whole scan');
    for (const token of drive.tokens()) assert.ok(registered.has(token), 'access token registered');
    assert.ok([...registered].some((v) => v.split('.').length === 3), 'the signed assertion was registered');
    const text = [...logs, ...sessionLogs].join('\n');
    for (const secret of [sa.key.private_key, ...drive.tokens()]) assert.ok(!text.includes(secret));
  });

  test('OAuth refresh token: a grant with drive.readonly works; a metadata-only or a writable grant is refused (SOURCE_FORBIDDEN)', async () => {
    const credentials = { oauthClientId: 'client-id.apps.googleusercontent.com', oauthClientSecret: 'GOCSPX-fixture-secret', oauthRefreshToken: '1//fixture-refresh-token-0123456789' };
    const settings = settingsFor({ auth: 'oauth-refresh-token' });
    const run = async (grantedScope) => {
      const t = tree();
      Object.assign(t, { refreshToken: credentials.oauthRefreshToken, clientId: credentials.oauthClientId, grantedScope });
      const { session, drive } = await openSession({ tree: t, settings, credentials });
      return session.beginScan({ kind: 'all' }, makeOp(drive.fetch).op);
    };
    assert.ok((await run(SCOPE)).scanId);
    await assert.rejects(run('https://www.googleapis.com/auth/drive.metadata.readonly'), { code: 'SOURCE_FORBIDDEN', message: /lacks a required read-only scope/ });
    await assert.rejects(run(`${SCOPE} https://www.googleapis.com/auth/drive`), { code: 'SOURCE_FORBIDDEN', message: /more than read-only access/ });
  });

  test('token errors map to codes without provider text: invalid_grant → SOURCE_UNAUTHORIZED; missing credential → SOURCE_CONFIG_INVALID; no registerSecret → SOURCE_UNSUPPORTED before any request', async () => {
    const stranger = makeServiceAccount({ clientEmail: 'stranger@foliwake-fixture.iam.gserviceaccount.com' });
    const a = await openSession({ tree: tree(), credentials: { serviceAccountKey: stranger.json } });
    await assert.rejects(a.session.beginScan({ kind: 'all' }, makeOp(a.drive.fetch).op), (error) => {
      assert.equal(error.code, 'SOURCE_UNAUTHORIZED');
      assert.doesNotMatch(error.message, /SECRET-DETAIL|unknown account/);
      return true;
    });
    const b = await openSession({ tree: tree(), credentials: {} });
    await assert.rejects(b.session.beginScan({ kind: 'all' }, makeOp(b.drive.fetch).op), { code: 'SOURCE_CONFIG_INVALID', message: /serviceAccountKey/ });
    const c = await openSession({ tree: tree(), registerSecret: false });
    await assert.rejects(c.session.beginScan({ kind: 'all' }, makeOp(c.drive.fetch).op), { code: 'SOURCE_UNSUPPORTED' });
    assert.equal(c.drive.requests.length, 0);
  });

  test('a 401 from Drive refreshes the token once and repeats the request', async () => {
    const t = tree();
    let once = true;
    t.fail = [(req) => (req.url.includes('alt=media') && once ? ((once = false), googleError(401, 'authError')) : undefined)];
    const { session, drive } = await openSession({ tree: t });
    const { items } = await scanAll(session, makeOp(drive.fetch).op);
    assert.equal(items.length, 1);
    assert.equal(drive.requests.filter((r) => r.url === 'https://oauth2.googleapis.com/token').length, 2);
  });
});

describe('Drive errors', () => {
  const answers = [
    ['folder not found / not shared (404)', (t) => delete t.files[ROOT], 'SOURCE_UNAVAILABLE', /not found or is not shared with this source/],
    ['not a folder', (t) => (t.files[ROOT].mimeType = 'text/markdown'), 'SOURCE_CONFIG_INVALID', /is not a Drive folder/],
    ['folder in the trash', (t) => (t.files[ROOT].trashed = true), 'SOURCE_UNAVAILABLE', /is in the trash/],
    ['no access (403 forbidden)', (t) => (t.fail = [(req) => (req.url.startsWith('https://www.googleapis.com/') ? googleError(403, 'insufficientFilePermissions') : undefined)]), 'SOURCE_FORBIDDEN', /access denied \(HTTP 403\)/],
    ['rate limit (429, Retry-After)', (t) => (t.fail = [(req) => (req.url.includes('?q=') || req.url.includes('files?') ? googleError(429, 'rateLimitExceeded', { 'retry-after': '7' }) : undefined)]), 'SOURCE_RATE_LIMITED', /rate-limited/],
    ['daily quota (403 dailyLimitExceeded)', (t) => (t.fail = [(req) => (req.url.includes('drive/v3/files?') ? googleError(403, 'dailyLimitExceeded') : undefined)]), 'SOURCE_RATE_LIMITED', /daily Google API quota/],
    ['server error (503)', (t) => (t.fail = [(req) => (req.url.includes('drive/v3/files?') ? googleError(503, 'backendError') : undefined)]), 'SOURCE_UNAVAILABLE', /Google is unavailable \(HTTP 503\)/],
    ['incomplete listing', (t) => (t.fail = [(req) => (req.url.includes('drive/v3/files?') ? json(200, { files: [], incompleteSearch: true }) : undefined)]), 'SOURCE_UNAVAILABLE', /incomplete folder listing/],
  ];
  for (const [name, edit, code, message] of answers) {
    test(`${name} → ${code} from beginScan (never an empty scan); checkConnection reports it`, async () => {
      const t = tree();
      edit(t);
      const { session, drive } = await openSession({ tree: t });
      await assert.rejects(session.beginScan({ kind: 'all' }, makeOp(drive.fetch).op), (error) => {
        assert.equal(error.code, code, error.message);
        assert.match(error.message, message);
        assert.doesNotMatch(error.message, /SECRET-PROVIDER-MESSAGE|provider detail|https?:\/\//);
        if (code === 'SOURCE_RATE_LIMITED' && /429/.test(name)) assert.equal(error.retryAfterMs, 7000);
        return true;
      });
      const check = ok(validators.validateConnectionResult(await session.checkConnection(makeOp(drive.fetch).op)), 'checkConnection');
      assert.equal(check.ok, false);
      assert.equal(check.diagnostics[0].code, code);
    });
  }

  test('an image download refused by Drive is a readMedia error with the mapped code and retry hint', async () => {
    const t = tree();
    const { session, drive } = await openSession({ tree: t });
    const { op } = makeOp(drive.fetch);
    const { handle } = await scanAll(session, op);
    await session.readPage({ scanId: handle.scanId, nativeId: 'intro', pageId: 'intro', expectedRevision: null }, op);
    t.fail = [(req) => (req.url.includes(`${t.idOf('images/x.png')}?alt=media`) ? googleError(429, 'userRateLimitExceeded', { 'retry-after': '3' }) : undefined)];
    const r = ok(validators.validateMediaResult(await session.readMedia({ scanId: handle.scanId, nativeId: 'intro', handle: 'images/x.png' }, op)), 'readMedia');
    assert.equal(r.kind, 'error');
    assert.equal(r.diagnostic.code, 'SOURCE_RATE_LIMITED');
    assert.equal(r.retryable, true);
    assert.equal(r.retryAfterMs, 3000);
    t.fail = [];
    const again = await session.readMedia({ scanId: handle.scanId, nativeId: 'intro', handle: 'images/x.png' }, op);
    assert.equal(again.kind, 'ready', 'a failed download is retried by a later request');
  });

  test('checkConnection: an existing folder passes with the binding; an empty one warns', async () => {
    const { session, drive } = await openSession({ tree: tree() });
    const check = ok(validators.validateConnectionResult(await session.checkConnection(makeOp(drive.fetch).op)), 'checkConnection');
    assert.deepEqual([check.ok, check.binding, check.diagnostics], [true, `google-drive-folder:${ROOT}`, []]);
    const empty = await openSession({ tree: new DriveTree({}) });
    const r = await empty.session.checkConnection(makeOp(empty.drive.fetch).op);
    assert.equal(r.ok, true);
    assert.equal(r.diagnostics[0].code, 'SOURCE_EMPTY_DISCOVERY');
  });

  test('a subfolder name used by two folders is ambiguous (SOURCE_UNSUPPORTED)', async () => {
    const t = tree();
    t.add('ru', { mimeType: FOLDER_MIME });
    t.add('ru', { mimeType: FOLDER_MIME });
    const { session, drive } = await openSession({ tree: t, settings: settingsFor({ subfolder: 'ru' }) });
    await assert.rejects(session.beginScan({ kind: 'all' }, makeOp(drive.fetch).op), { code: 'SOURCE_UNSUPPORTED', message: /2 folders named ru/ });
  });

  test('the request budget and cancellation stop the scan with their codes', async () => {
    const { session, drive } = await openSession({ tree: tree() });
    await assert.rejects(session.beginScan({ kind: 'all' }, makeOp(drive.fetch, { limits: { maxItems: 10, maxPageBytes: 1 << 20, maxMediaBytes: 1 << 20, maxRequests: 2 } }).op), { code: 'SOURCE_LIMIT_EXCEEDED', message: /request budget/ });
    const cancelled = makeOp(drive.fetch);
    cancelled.controller.abort();
    await assert.rejects(session.beginScan({ kind: 'all' }, cancelled.op), { code: 'SOURCE_CANCELLED' });
  });
});
