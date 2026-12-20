// Test helpers: a fake Google (token endpoint, Drive v3 files.get/list, Docs v1
// documents.get, image host) behind a fake `op.fetch`. No network, no real
// credentials: the service-account key is generated per test run.
import '../../isolate-ledger.js';
import assert from 'node:assert/strict';
import { generateKeyPairSync, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Supported test exports of the engine (`foliwake/plugin-testing`):
// the runtime result validators and the settings-schema parser/validator.
import * as v from 'foliwake/plugin-testing';
import { imageReferences, validateGeneratedPage } from 'foliwake/plugin-helpers';
import { parseObjectSchema, validateSettings } from 'foliwake/plugin-testing';

export const schema = { parseObjectSchema, validateSettings };

export const here = path.dirname(fileURLToPath(import.meta.url));
export const fixture = (name) => JSON.parse(readFileSync(path.join(here, 'fixtures', name), 'utf8'));
export const fixtureText = (name) => readFileSync(path.join(here, 'fixtures', name), 'utf8');

export const FOLDER = 'fldr0000000000GuidesAA';
export const DOC_GUIDE = '1GuideDocAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
export const DOC_FAQ = '1FaqDocBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';
export const DOC_TABS = '1TabsDocCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC';
export const SCOPES = 'https://www.googleapis.com/auth/documents.readonly https://www.googleapis.com/auth/drive.metadata.readonly';
/** The scopes of the connector's Sheets reads: the above and spreadsheets.readonly. */
export const SHEETS_SCOPES = `${SCOPES} https://www.googleapis.com/auth/spreadsheets.readonly`;

// A real 1×1 PNG.
export const PNG = Uint8Array.from(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64'));
// A real 2×2 baseline JPEG, self-made with sharp 0.35.5 (decodable by the engine's media pipeline).
export const JPEG = Uint8Array.from(Buffer.from('/9j/2wBDAAYEBQYFBAYGBQYHBwYIChAKCgkJChQODwwQFxQYGBcUFhYaHSUfGhsjHBYWICwgIyYnKSopGR8tMC0oMCUoKSj/2wBDAQcHBwoIChMKChMoGhYaKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCj/wAARCAACAAIDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAT/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFAEBAAAAAAAAAAAAAAAAAAAABv/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/AKQAI2f/2Q==', 'base64'));

/** A per-run service-account key (never a real one). */
export function makeServiceAccount({ clientEmail = 'foliwake-fixture@foliwake-fixture.iam.gserviceaccount.com' } = {}) {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const key = {
    type: 'service_account',
    project_id: 'foliwake-fixture',
    private_key_id: 'fixturekey0000000000000000000000000000001',
    private_key: pem,
    client_email: clientEmail,
    client_id: '100000000000000000001',
    token_uri: 'https://attacker.invalid/token',
  };
  return { json: JSON.stringify(key), publicKey, key };
}

const json = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
const googleError = (status, reason, extraHeaders = {}) => json(status, { error: { code: status, message: `SECRET-PROVIDER-MESSAGE ${reason}`, errors: [{ domain: 'global', reason, message: 'provider detail' }] } }, extraHeaders);

/**
 * The fake Google. `state` is mutable during a test:
 *   files: { [id]: { name, mimeType, version, trashed?, parents?, driveId? } }
 *   docs: { [id]: Docs API document JSON }
 *   images: { [url]: { status?, bytes, headers? } }
 *   listPageSize: page size the fake uses for files.list
 *   fail: [(req) => Response | undefined]  — injected failures, first match wins
 *   onRequest: (req) => void  — called before answering (to mutate state "during" a fetch)
 *   grantedScope: scope string the token endpoint grants
 */
export function makeGoogle(state, saOrList) {
  const accounts = Array.isArray(saOrList) ? saOrList : [saOrList];
  const requests = [];
  let tokenCount = 0;
  let currentToken = null;
  // The newest access token per identity (service-account e-mail or OAuth client) and scope set: each stays valid.
  const tokens = new Map();
  const fetch = async (url, init = {}) => {
    const method = init.method ?? 'GET';
    const headers = Object.fromEntries(Object.entries(init.headers ?? {}).map(([k, val]) => [k.toLowerCase(), val]));
    const req = { url, method, headers, body: typeof init.body === 'string' ? init.body : init.body ? Buffer.from(init.body).toString() : null, redirect: init.redirect ?? 'follow' };
    requests.push(req);
    assert.ok(['GET', 'HEAD', 'POST'].includes(method), 'approved methods only');
    if (req.body !== null) {
      assert.equal(method, 'POST', 'request bodies are POST-only');
      assert.ok(Buffer.byteLength(req.body) <= 64 * 1024, 'POST body ≤ 64 KiB');
    }
    state.onRequest?.(req);
    for (const rule of state.fail ?? []) {
      const answer = rule(req);
      if (answer) return answer;
    }
    const u = new URL(url);
    if (u.href === 'https://oauth2.googleapis.com/token') {
      assert.equal(method, 'POST');
      assert.equal(headers['content-type'], 'application/x-www-form-urlencoded');
      const form = new URLSearchParams(req.body);
      let scope = state.grantedScope ?? SCOPES;
      let identity = null;
      if (form.get('grant_type') === 'urn:ietf:params:oauth:grant-type:jwt-bearer') {
        const [h, c, s] = String(form.get('assertion')).split('.');
        const header = JSON.parse(Buffer.from(h, 'base64url').toString());
        const claims = JSON.parse(Buffer.from(c, 'base64url').toString());
        const sa = accounts.find((a) => a.key.client_email === claims.iss);
        if (!sa) return json(400, { error: 'invalid_grant', error_description: 'unknown account' });
        identity = sa.key.client_email;
        assert.deepEqual(header, { alg: 'RS256', typ: 'JWT', kid: sa.key.private_key_id });
        assert.equal(claims.aud, 'https://oauth2.googleapis.com/token');
        assert.equal(claims.iss, sa.key.client_email);
        assert.ok([SCOPES, SHEETS_SCOPES].includes(claims.scope), `requested scopes ${claims.scope}`);
        assert.ok(claims.exp - claims.iat <= 3600);
        if (!verify('RSA-SHA256', Buffer.from(`${h}.${c}`), sa.publicKey, Buffer.from(s, 'base64url'))) return json(400, { error: 'invalid_grant', error_description: 'bad signature' });
        scope = claims.scope;
      } else if (form.get('grant_type') === 'refresh_token') {
        if (form.get('refresh_token') !== state.refreshToken || form.get('client_id') !== state.clientId) return json(400, { error: 'invalid_grant', error_description: 'Token has been expired or revoked. SECRET-DETAIL' });
        identity = `oauth:${form.get('client_id')}`;
      } else return json(400, { error: 'unsupported_grant_type' });
      tokenCount += 1;
      currentToken = `ya29.fixture-access-token-${tokenCount}-${'x'.repeat(20)}`;
      tokens.set(`${identity} ${scope}`, currentToken);
      return json(200, { access_token: currentToken, expires_in: state.expiresIn ?? 3599, token_type: 'Bearer', scope });
    }
    if (u.hostname.endsWith('.googleusercontent.com') || u.hostname === 'docs.google.com') {
      assert.equal(headers.authorization, undefined, 'image URLs are fetched without the access token');
      const image = state.images?.[url];
      if (!image) return new Response('not found', { status: 404 });
      // A redirect (images[url].location) is returned as it is: the fixture never follows one itself.
      if (image.location) return new Response(null, { status: image.status ?? 302, headers: { location: image.location } });
      return new Response(image.bytes, { status: image.status ?? 200, headers: image.headers ?? { 'content-type': 'image/png' } });
    }
    if (currentToken === null || ![...tokens.values()].some((t) => headers.authorization === `Bearer ${t}`)) return googleError(401, 'authError');
    if (u.hostname === 'www.googleapis.com' && u.pathname.startsWith('/drive/v3/files')) {
      assert.equal(method, 'GET');
      const id = decodeURIComponent(u.pathname.slice('/drive/v3/files'.length).replace(/^\//, ''));
      if (id) {
        const file = state.files[id];
        if (!file) return googleError(404, 'notFound');
        return json(200, { id, trashed: false, parents: [], ...file });
      }
      const q = u.searchParams.get('q') ?? '';
      const listing = /^'([^']+)' in parents and mimeType = 'application\/vnd\.google-apps\.(document|spreadsheet)'/;
      const [, folder, type] = new RegExp(`${listing.source} and trashed = false$`).exec(q) ?? [];
      assert.ok(folder, `unexpected query ${q}`);
      if (!state.files[folder]) return googleError(404, 'notFound');
      const all = Object.entries(state.files)
        .filter(([, f]) => (f.parents ?? []).includes(folder) && !f.trashed)
        .filter(([, f]) => f.mimeType === `application/vnd.google-apps.${type}`)
        .map(([fid, f]) => ({ id: fid, trashed: false, ...f }));
      const size = state.listPageSize ?? Number(u.searchParams.get('pageSize'));
      const offset = Number((u.searchParams.get('pageToken') ?? 'tok-0').slice(4));
      const files = all.slice(offset, offset + size);
      const body = { files };
      if (offset + size < all.length) body.nextPageToken = `tok-${offset + size}`;
      return json(200, body);
    }
    if (u.hostname === 'docs.googleapis.com' && u.pathname.startsWith('/v1/documents/')) {
      assert.equal(u.searchParams.get('includeTabsContent'), 'true');
      assert.equal(u.searchParams.get('suggestionsViewMode'), 'PREVIEW_WITHOUT_SUGGESTIONS');
      const id = decodeURIComponent(u.pathname.slice('/v1/documents/'.length));
      const doc = state.docs[id];
      if (!doc) return json(404, { error: { code: 404, status: 'NOT_FOUND', message: 'Requested entity was not found.' } });
      return json(200, structuredClone(doc));
    }
    if (u.hostname === 'sheets.googleapis.com' && state.sheets) return state.sheets(url, req);
    return new Response('no route', { status: 599 });
  };
  return { fetch, requests, token: () => currentToken, tokenCount: () => tokenCount, tokens: () => [...tokens.values()] };
}

export { googleError, json };

export function makeOp(fetch, overrides = {}) {
  const logs = [];
  const logger = { info: (m) => logs.push(m), warn: (m) => logs.push(m) };
  const controller = new AbortController();
  const op = {
    signal: controller.signal,
    deadline: Date.now() + 30_000,
    limits: { maxItems: 1000, maxPageBytes: 1 << 20, maxMediaBytes: 10 << 20, maxRequests: 1000 },
    scratchDir: '/nonexistent-scratch',
    fetch,
    logger,
    ...overrides,
  };
  return { op, controller, logs };
}

/** Asserts a validator result and returns the checked value. */
export function ok(result, what) {
  assert.equal(result.ok, true, `${what}: ${result.ok ? '' : result.problem}`);
  return result.value;
}

export const validators = v;

/** A Docs API text-run paragraph element. */
export const run = (content, textStyle = {}) => ({ textRun: { content, textStyle } });
/** A paragraph structural element. */
export const para = (elements, style = 'NORMAL_TEXT', extra = {}) => ({ paragraph: { elements: elements.map((e) => (typeof e === 'string' ? run(e) : e)), paragraphStyle: { namedStyleType: style }, ...extra } });
/** A table cell with one paragraph per string (or element list). */
export const cell = (...paragraphs) => ({ content: paragraphs.map((p) => para(Array.isArray(p) ? p : [`${p}\n`])), tableCellStyle: { rowSpan: 1, columnSpan: 1 } });
/** A table structural element from rows of cells. */
export const table = (rows) => ({ table: { rows: rows.length, columns: 2, tableRows: rows.map((cells) => ({ tableCells: cells })) } });
/** A document with one tab. */
export function doc(id, title, content, extra = {}) {
  return {
    documentId: id,
    title,
    tabs: [{ tabProperties: { tabId: 't.0', title: 'Tab 1', index: 0 }, documentTab: { body: { content: [{ sectionBreak: {} }, ...content] }, inlineObjects: {}, lists: {}, ...extra } }],
  };
}
export const imageObject = (contentUri, description = '', title = '') => ({ inlineObjectProperties: { embeddedObject: { title, description, imageProperties: { contentUri } } } });
export const image = (id) => ({ inlineObjectElement: { inlineObjectId: id } });

export const URL_PHOTO = 'https://lh7-rt.googleusercontent.com/docsz/photo1-capability-PRIVATE?key=PRIVATEKEY1';
export const URL_HERO = 'https://lh7-rt.googleusercontent.com/docsz/hero1-capability-PRIVATE?key=PRIVATEKEY2';
export const DOC_MIME = 'application/vnd.google-apps.document';
export const FOLDER_MIME = 'application/vnd.google-apps.folder';

/** The standard fixture upstream: a folder with the guide document (and optional extras). */
export function guideState(extra = {}) {
  return {
    files: {
      [FOLDER]: { name: 'Guides', mimeType: FOLDER_MIME, version: '3' },
      [DOC_GUIDE]: { name: 'Getting started', mimeType: DOC_MIME, version: '41', parents: [FOLDER] },
    },
    docs: { [DOC_GUIDE]: fixture('guide.document.json') },
    images: {
      [URL_PHOTO]: { bytes: JPEG, headers: { 'content-type': 'image/jpeg' } },
      [URL_HERO]: { bytes: PNG, headers: { 'content-type': 'image/png' } },
    },
    ...extra,
  };
}

export const guideSettings = (extra = {}) => ({ auth: 'service-account', folderId: FOLDER, pages: [{ documentId: DOC_GUIDE, path: '/guides/getting-started', lang: 'en' }], ...extra });

/**
 * A ready session over `state`. Returns everything a test inspects.
 * `credentials` defaults to a fresh service-account key.
 */
export async function openSession({ plugin, state, settings, credentials, sa = makeServiceAccount(), sourceId = 'guides' }) {
  const google = makeGoogle(state, sa);
  const sessionLogs = [];
  const logger = { info: (m) => sessionLogs.push(m), warn: (m) => sessionLogs.push(m) };
  const registry = fakeSecretRegistry();
  const session = await plugin.create(settings, { sourceId, credentials: credentials ?? { serviceAccountKey: sa.json }, logger, registerSecret: registry.registerSecret });
  return { google, session, sa, sessionLogs, registered: registry.values };
}

/** listItems until complete, validating every batch. */
export async function listAll(session, scanId, op) {
  const items = [];
  let cursor = null;
  let batches = 0;
  for (;;) {
    const batch = ok(v.validateItemBatch(await session.listItems(scanId, cursor, op)), 'listItems');
    batches += 1;
    items.push(...batch.items);
    if (batch.complete) return { items, batches };
    cursor = batch.next;
  }
}

/**
 * A fake of the engine's SessionContext.registerSecret with the agreed
 * semantics: TypeError for < 8 characters, 64 distinct values, then RangeError;
 * re-registering is free; exception texts never contain the value.
 */
export function fakeSecretRegistry({ limit = 64, events = null } = {}) {
  const values = new Set();
  return {
    values,
    registerSecret(value) {
      if (typeof value !== 'string' || value.length < 8) throw new TypeError('registerSecret: a secret must have at least 8 characters');
      if (!values.has(value) && values.size >= limit) throw new RangeError(`registerSecret: at most ${limit} secrets per session`);
      values.add(value);
      events?.push({ kind: 'register', value });
    },
  };
}

/**
 * Runs the engine's real page validator (`validateGeneratedPage`) over a ready
 * page, with the bytes `readMedia` returns for its images, and maps every
 * engine diagnostic through the page's LocationMap to its native origin.
 */
export async function engineValidate(session, scanId, nativeId, page) {
  const media = {};
  const byName = new Map(page.media.map((m) => [m.name, m.handle]));
  for (const ref of imageReferences(page.markdown, page.document)) {
    const handle = byName.get(ref.reference);
    if (!handle) continue;
    const result = await session.readMedia({ scanId, nativeId, handle }, makeOp(async () => assert.fail('readMedia must not fetch')).op);
    if (result.kind === 'ready') media[ref.path] = result.bytes;
  }
  const diagnostics = await validateGeneratedPage(page.markdown, page.document, { media });
  return diagnostics.map((d) => ({
    ...d,
    origin: page.locations.kind === 'ranges' ? (page.locations.ranges.find((r) => r.fromLine <= d.line && d.line <= r.toLine)?.origin ?? null) : null,
  }));
}
