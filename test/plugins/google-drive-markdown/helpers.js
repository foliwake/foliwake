// Test helpers of the google-drive-markdown connector. TEST-ONLY.
//
// - The connector is loaded as a deployment installs it: copies of
//   plugins/google-drive-markdown and plugins/google-docs (its dependency)
//   under <tmp>/node_modules/@foliwake/, plus node_modules/foliwake → this
//   repository.
// - A fake Google Drive (token endpoint, Drive v3 files.get / files.list /
//   alt=media) behind a fake `op.fetch`, with synthetic responses shaped like
//   the documented Drive v3 answers. No network, no real credentials: the
//   service-account key is generated per test run (google-docs helpers).
import '../../isolate-ledger.js';
import assert from 'node:assert/strict';
import { createHash, verify } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import * as validators from 'foliwake/plugin-testing';

import { JPEG, PNG, makeServiceAccount } from '../google-docs/helpers.js';

export { JPEG, PNG, makeServiceAccount, validators };

export const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
export const SCOPE = 'https://www.googleapis.com/auth/drive.readonly';
export const FOLDER_MIME = 'application/vnd.google-apps.folder';
export const DOC_MIME = 'application/vnd.google-apps.document';
export const SHORTCUT_MIME = 'application/vnd.google-apps.shortcut';
export const ROOT = 'rootFolder00000000Lessons';

// ---------------------------------------------------------------- installed package

const deployment = mkdtempSync(path.join(os.tmpdir(), 'foliwake-gdm-plugin-'));
process.on('exit', () => rmSync(deployment, { recursive: true, force: true }));
const modules = path.join(deployment, 'node_modules');
mkdirSync(path.join(modules, '@foliwake'), { recursive: true });
const noModules = (src) => !src.split(path.sep).includes('node_modules');
/** The installed plugin package directory. */
export const pluginDir = path.join(modules, '@foliwake', 'google-drive-markdown');
cpSync(path.join(REPO, 'plugins', 'google-drive-markdown'), pluginDir, { recursive: true, filter: noModules });
cpSync(path.join(REPO, 'plugins', 'google-docs'), path.join(modules, '@foliwake', 'google-docs'), { recursive: true, filter: noModules });
symlinkSync(REPO, path.join(modules, 'foliwake'), 'dir');
// The connector's own third-party dependencies (the engine's Markdown parser), as an install would place them.
for (const dep of ['remark-frontmatter', 'remark-parse', 'unified', 'yaml']) symlinkSync(realpathSync(path.join(REPO, 'plugins', 'google-drive-markdown', 'node_modules', dep)), path.join(modules, dep), 'dir');
/** A foliwake.plugins.json next to the deployment that names the package. */
export const registryFile = path.join(deployment, 'foliwake.plugins.json');
writeFileSync(registryFile, JSON.stringify({ version: 1, plugins: [{ package: '@foliwake/google-drive-markdown' }] }));
const index = await import(pathToFileURL(path.join(pluginDir, 'dist', 'index.js')).href);
export const { createPlugin, descriptor } = index;

// ---------------------------------------------------------------- content

/** A Foliwake Markdown page. */
export const page = (id, title, body = 'Text.', { path: pagePath = `/lessons/${id}` } = {}) => `---\nid: ${id}\npath: ${pagePath}\ntitle: ${title}\n---\n\n# ${title}\n\n${body}\n`;

// ---------------------------------------------------------------- fake Drive tree

let counter = 0;
const newId = () => `file${String((counter += 1)).padStart(12, '0')}xyz`;
const md5 = (bytes) => createHash('md5').update(bytes).digest('hex');
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

/**
 * The fake Drive's state: `files` by ID ({ name, mimeType, parents, trashed,
 * bytes?, md5?, sha256?, size?, modifiedTime }), plus test knobs:
 *   listPageSize, fail: [(req) => Response | undefined], onRequest(req),
 *   grantedScope, refreshToken, clientId.
 * Paths ('lessons/images/a.png') are resolved through folder names (first match).
 */
export class DriveTree {
  constructor(spec = {}, rootId = ROOT) {
    this.root = rootId;
    this.files = { [rootId]: { name: 'Lessons', mimeType: FOLDER_MIME, parents: [] } };
    this.fail = [];
    for (const [p, content] of Object.entries(spec)) this.add(p, content);
  }

  /** The ID at `p` (folders by name, first match), or null. */
  idOf(p) {
    let parent = this.root;
    for (const segment of p.split('/')) {
      const hit = Object.entries(this.files).find(([, f]) => f.parents.includes(parent) && f.name === segment && !f.trashed);
      if (!hit) return null;
      parent = hit[0];
    }
    return parent;
  }

  /** Folder ID for `dir` (created when missing). */
  folder(dir) {
    let parent = this.root;
    if (dir === '') return parent;
    for (const segment of dir.split('/')) {
      const hit = Object.entries(this.files).find(([, f]) => f.parents.includes(parent) && f.name === segment && f.mimeType === FOLDER_MIME && !f.trashed);
      if (hit) parent = hit[0];
      else {
        const id = newId();
        this.files[id] = { name: segment, mimeType: FOLDER_MIME, parents: [parent] };
        parent = id;
      }
    }
    return parent;
  }

  /**
   * Adds a file (always a new Drive item, even when the name exists: Drive allows duplicates).
   * `content`: string/bytes, or { mimeType, bytes?, ... } for native files and shortcuts.
   */
  add(p, content, extra = {}) {
    const parts = p.split('/');
    const name = parts.pop();
    const parent = this.folder(parts.join('/'));
    const id = newId();
    const entry = typeof content === 'string' || content instanceof Uint8Array ? { bytes: Buffer.from(content) } : { ...content };
    this.files[id] = { name, mimeType: entry.mimeType ?? 'application/octet-stream', parents: [parent], modifiedTime: '2026-10-30T10:00:00.000Z', ...entry, ...extra };
    return id;
  }

  /** Replaces the bytes of the file at `p` (an author edit: same ID, new checksum and time). */
  set(p, content, extra = {}) {
    const id = this.idOf(p);
    assert.ok(id, `no file at ${p}`);
    this.files[id] = { ...this.files[id], bytes: Buffer.from(content), md5: undefined, sha256: undefined, size: undefined, modifiedTime: new Date().toISOString(), ...extra };
    return id;
  }

  /** Moves the file at `p` to the trash. */
  trash(p) {
    const id = this.idOf(p);
    assert.ok(id, `no file at ${p}`);
    this.files[id] = { ...this.files[id], trashed: true };
  }

  /** The Drive v3 metadata of a file as files.get / files.list would return it. */
  meta(id) {
    const f = this.files[id];
    const out = { id, name: f.name, mimeType: f.mimeType, trashed: f.trashed === true, modifiedTime: f.modifiedTime ?? '2026-10-30T10:00:00.000Z' };
    out.parents = [...f.parents];
    if (f.bytes && !f.mimeType.startsWith('application/vnd.google-apps.')) {
      // `md5: null` leaves the checksum out (as Drive may); any other value is reported as given.
      if (f.md5 !== null) out.md5Checksum = f.md5 ?? md5(f.bytes);
      if (f.sha256 !== null) out.sha256Checksum = f.sha256 ?? sha256(f.bytes); // `sha256: null` leaves it out
      if (f.size !== null) out.size = String(f.size ?? f.bytes.byteLength); // `size: null` leaves it out
      out.headRevisionId = f.headRevision ?? `rev-${md5(f.bytes).slice(0, 12)}`;
    }
    if (f.version !== undefined) out.version = String(f.version); // a Google Docs document's Drive version
    if (f.driveId) out.driveId = f.driveId;
    // `editor`: the last editor as Drive reports it (with an e-mail address and photo the connector must never keep).
    if (f.editor) out.lastModifyingUser = { displayName: f.editor, emailAddress: 'editor@example.invalid', photoLink: 'https://lh3.example.invalid/photo.jpg', kind: 'drive#user' };
    return out;
  }
}

const json = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
export const googleError = (status, reason, headers = {}) => json(status, { error: { code: status, message: `SECRET-PROVIDER-MESSAGE ${reason}`, errors: [{ domain: 'global', reason, message: 'provider detail' }] } }, headers);
export { json };

/**
 * The fake Google over a DriveTree. Returns { fetch, requests, downloads(), tokens() }.
 * @param {DriveTree} tree
 * @param {ReturnType<typeof makeServiceAccount> | Array<ReturnType<typeof makeServiceAccount>>} saOrList
 */
export function makeDrive(tree, saOrList) {
  const accounts = Array.isArray(saOrList) ? saOrList : [saOrList];
  const requests = [];
  const tokens = new Set();
  let tokenCount = 0;
  const fetch = async (url, init = {}) => {
    const method = init.method ?? 'GET';
    const headers = Object.fromEntries(Object.entries(init.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
    const req = { url, method, headers, body: typeof init.body === 'string' ? init.body : init.body ? Buffer.from(init.body).toString() : null };
    requests.push(req);
    assert.ok(['GET', 'HEAD', 'POST'].includes(method), 'approved methods only');
    tree.onRequest?.(req);
    for (const rule of tree.fail ?? []) {
      const answer = rule(req);
      if (answer) return answer;
    }
    const u = new URL(url);
    if (u.href === 'https://oauth2.googleapis.com/token') {
      assert.equal(method, 'POST');
      const form = new URLSearchParams(req.body);
      let scope = tree.grantedScope ?? SCOPE;
      if (form.get('grant_type') === 'urn:ietf:params:oauth:grant-type:jwt-bearer') {
        const [h, c, s] = String(form.get('assertion')).split('.');
        const claims = JSON.parse(Buffer.from(c, 'base64url').toString());
        const sa = accounts.find((a) => a.key.client_email === claims.iss);
        if (!sa) return json(400, { error: 'invalid_grant', error_description: 'unknown account SECRET-DETAIL' });
        assert.equal(claims.scope, SCOPE, 'the connector requests exactly drive.readonly');
        assert.equal(claims.aud, 'https://oauth2.googleapis.com/token');
        if (!verify('RSA-SHA256', Buffer.from(`${h}.${c}`), sa.publicKey, Buffer.from(s, 'base64url'))) return json(400, { error: 'invalid_grant' });
        scope = SCOPE;
      } else if (form.get('grant_type') === 'refresh_token') {
        if (form.get('refresh_token') !== tree.refreshToken || form.get('client_id') !== tree.clientId) return json(400, { error: 'invalid_grant', error_description: 'Token has been expired or revoked. SECRET-DETAIL' });
      } else return json(400, { error: 'unsupported_grant_type' });
      tokenCount += 1;
      const token = `ya29.fixture-drive-token-${tokenCount}-${'x'.repeat(20)}`;
      tokens.add(token);
      return json(200, { access_token: token, expires_in: 3599, token_type: 'Bearer', scope });
    }
    if (![...tokens].some((t) => headers.authorization === `Bearer ${t}`)) return googleError(401, 'authError');
    // `tree.sheets`: the fake Sheets API (google-docs/sheets-fake.js), behind the same tokens.
    if (u.hostname === 'sheets.googleapis.com' && tree.sheets) return tree.sheets(url, req);
    assert.equal(u.hostname, 'www.googleapis.com', `unexpected host ${u.hostname}`);
    assert.ok(u.pathname.startsWith('/drive/v3/files'), `unexpected path ${u.pathname}`);
    assert.equal(method, 'GET');
    const id = decodeURIComponent(u.pathname.slice('/drive/v3/files'.length).replace(/^\//, ''));
    if (id) {
      const file = tree.files[id];
      if (!file) return googleError(404, 'notFound');
      if (u.searchParams.get('alt') === 'media') {
        if (file.mimeType.startsWith('application/vnd.google-apps.')) return googleError(403, 'fileNotDownloadable');
        return new Response(file.bytes, { status: 200, headers: { 'content-type': file.mimeType, ...(file.lieLength ? {} : { 'content-length': String(file.bytes.byteLength) }) } });
      }
      return json(200, tree.meta(id));
    }
    const q = u.searchParams.get('q') ?? '';
    // One folder (`'a' in parents and trashed = false`) or several (`trashed = false and ('a' in parents or …)`).
    const single = /^'([^']+)' in parents and trashed = false$/.exec(q)?.[1];
    const several = /^trashed = false and \(('[^']+' in parents(?: or '[^']+' in parents)*)\)$/.exec(q)?.[1];
    const parents = single ? [single] : several ? [...several.matchAll(/'([^']+)' in parents/g)].map((m) => m[1]) : null;
    assert.ok(parents, `unexpected query ${q}`);
    assert.match(u.searchParams.get('fields') ?? '', /^nextPageToken,incompleteSearch,files\(.*md5Checksum.*\)$/);
    if (several) assert.match(u.searchParams.get('fields') ?? '', /files\(.*parents.*\)/, 'a query of several folders lists `parents`');
    assert.ok(url.length <= 6000, `a files.list URL of ${url.length} characters`);
    // The corpus of the root folder: its shared drive, or My Drive (also a folder shared from another account's My Drive).
    const driveId = tree.files[tree.root]?.driveId ?? null;
    assert.equal(u.searchParams.get('corpora'), driveId ? 'drive' : 'user');
    assert.equal(u.searchParams.get('driveId'), driveId);
    // Knob: Google refusing queries of more than `maxQueryParents` folders (HTTP 400, as for a query it cannot run).
    if (tree.maxQueryParents !== undefined && parents.length > tree.maxQueryParents) return googleError(400, 'invalidQuery');
    if (parents.some((id) => !tree.files[id])) return googleError(404, 'notFound');
    const children = (fid) => tree.files[fid].parents.some((p) => parents.includes(p)) && !tree.files[fid].trashed;
    const all = Object.keys(tree.files).filter(children).map((fid) => tree.meta(fid));
    const size = tree.listPageSize ?? Number(u.searchParams.get('pageSize'));
    const offset = Number((u.searchParams.get('pageToken') ?? 'tok-0').slice(4));
    const body = { files: all.slice(offset, offset + size) };
    if (offset + size < all.length) body.nextPageToken = `tok-${offset + size}`;
    return json(200, body);
  };
  const isDownload = (r) => r.url.includes('alt=media');
  return {
    fetch,
    requests,
    tokens: () => [...tokens],
    downloads: () => requests.filter(isDownload).map((r) => Object.entries(tree.files).find(([fid]) => r.url.includes(`/files/${fid}?`))?.[0]),
    listings: () => requests.filter((r) => r.url.startsWith('https://www.googleapis.com/drive/v3/files?')).length,
    /** Drive requests by kind (files.list, alt=media, files.get) and token requests. */
    counts: () => ({
      list: requests.filter((r) => r.url.startsWith('https://www.googleapis.com/drive/v3/files?')).length,
      download: requests.filter(isDownload).length,
      metadata: requests.filter((r) => r.url.startsWith('https://www.googleapis.com/drive/v3/files/') && !isDownload(r)).length,
      token: requests.filter((r) => r.url === 'https://oauth2.googleapis.com/token').length,
    }),
  };
}

// ---------------------------------------------------------------- sessions and operations

export function makeOp(fetch, overrides = {}) {
  const logs = [];
  const controller = new AbortController();
  const op = {
    signal: controller.signal,
    deadline: Date.now() + 30_000,
    limits: { maxItems: 1000, maxPageBytes: 1 << 20, maxMediaBytes: 10 << 20, maxRequests: 1000 },
    scratchDir: '/nonexistent-scratch',
    fetch,
    logger: { info: (m) => logs.push(m), warn: (m) => logs.push(m) },
    ...overrides,
  };
  return { op, controller, logs };
}

/** A fake SessionContext.registerSecret with the engine's semantics. */
export function fakeSecretRegistry() {
  const values = new Set();
  return {
    values,
    registerSecret(value) {
      if (typeof value !== 'string' || value.length < 8) throw new TypeError('registerSecret: a secret must have at least 8 characters');
      if (!values.has(value) && values.size >= 64) throw new RangeError('registerSecret: at most 64 secrets per session');
      values.add(value);
    },
  };
}

export const settingsFor = (extra = {}) => ({ auth: 'service-account', folderId: ROOT, ...extra });

/** How fast a session of these tests reads a file still being saved again (the plugin's pause is 4 s). */
export const FAST_SETTLE = Object.freeze({ attempts: 3, delayMs: 5 });

/** A session over `tree` (`openItemCache`: the engine's item cache capability, absent by default). */
export async function openSession({
  tree, settings = settingsFor(), sa = makeServiceAccount(), credentials, registerSecret = true, sourceId = 'lessons', settle = FAST_SETTLE, openItemCache,
  tables, tableFiles, waitingTableFiles,
} = {}) {
  const plugin = createPlugin({ settle });
  const drive = makeDrive(tree, sa);
  const sessionLogs = [];
  const registry = fakeSecretRegistry();
  const ctx = { sourceId, credentials: credentials ?? { serviceAccountKey: sa.json }, logger: { info: (m) => sessionLogs.push(m), warn: (m) => sessionLogs.push(m) }, ...(registerSecret ? { registerSecret: registry.registerSecret } : {}) };
  if (openItemCache) ctx.openItemCache = openItemCache;
  if (tables) ctx.tables = tables; // SessionContext `tables`: the Sheet tabs collections name
  if (tableFiles) ctx.tableFiles = tableFiles; // SessionContext `tableFiles`: the table files collections name
  if (tableFiles) ctx.waitingTableFiles = waitingTableFiles ?? []; // of those, the ones only waiting code names
  const session = await plugin.create(settings, ctx);
  return { plugin, drive, session, sa, sessionLogs, registered: registry.values };
}

/** Asserts a validator result and returns the checked value. */
export function ok(result, what) {
  assert.equal(result.ok, true, `${what}: ${result.ok ? '' : result.problem}`);
  return result.value;
}

/** beginScan + every listItems batch, validated. */
export async function scanAll(session, op, scope = { kind: 'all' }) {
  const handle = ok(validators.validateScanHandle(await session.beginScan(scope, op)), 'beginScan');
  const items = [];
  let cursor = null;
  for (;;) {
    const batch = ok(validators.validateItemBatch(await session.listItems(handle.scanId, cursor, op)), 'listItems');
    items.push(...batch.items);
    if (batch.complete) return { handle, items };
    cursor = batch.next;
  }
}

/** readPage for a listed item, validated. */
export async function readPage(session, handle, item, op, pageId = item.nativeId) {
  const result = await session.readPage({ scanId: handle.scanId, nativeId: item.nativeId, pageId, expectedRevision: item.revision }, op);
  return ok(validators.validatePageResult(result, { nativeId: item.nativeId, pageId }), 'readPage');
}
