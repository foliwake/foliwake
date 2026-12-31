// Uploads for the media catalog through a dashboard session, on a real `foliwake admin` and real sites: the steps the
// command line makes with a key (batch check, a whole file, parts, going on, the end, cancelling), with the rights of
// the account, only with the session's CSRF header from the dashboard's own origin, and only for who began it.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Writable } from 'node:stream';
import { after, before, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import sharp from 'sharp';

import { openStore } from '../../dist/store/index.js';
import { sessionMediaRoutes } from '../../dist/http/session-media.js';
import { fileOf, grantOf, mediaSites, newRequest } from '../core/media-site.js';
import { signIn, startAdmin } from './helpers.js';

const T = { timeout: 120_000 };
const MiB = 1024 * 1024;
const PART = 16 * MiB;

let t;
let admin;
let owner;
let author;
let colleague;
let outsider;

const uploads = (route, site = 'a') => `/api/sites/${site}/media/files/${route}`;
const sha256Of = (bytes) => fileOf(bytes).sha256;

/** The headers the dashboard sends; `more` replaces some. */
const from = (client, more = {}) => ({
  cookie: client.cookie,
  origin: admin.origin,
  'x-foliwake-csrf': client.csrf,
  ...more,
});

/** One request with exact headers and a binary or JSON body. */
async function send(method, address, { headers = from(author), body, more = {} } = {}) {
  const isBytes = body === undefined || Buffer.isBuffer(body);
  const sent = isBytes ? body : JSON.stringify(body);
  const type = isBytes ? {} : { 'content-type': 'application/json' };
  const request = { method, headers: { ...type, ...headers, ...more }, body: sent };
  const response = await fetch(`${admin.origin}${address}`, request);
  const text = await response.text();
  const isJson = response.headers.get('content-type')?.startsWith('application/json');
  return { status: response.status, json: isJson ? JSON.parse(text) : null };
}

async function batch(file, { client = author, operation = 'upload' } = {}) {
  const body = { operation, objects: [file] };
  const { status, json } = await send('POST', uploads('batch'), { headers: from(client), body });
  assert.equal(status, 200, JSON.stringify(json));
  return json.objects[0];
}

const partOf = (bytes, n) => bytes.subarray((n - 1) * PART, n * PART);

function sendPart(href, bytes, n, options = {}) {
  const body = partOf(bytes, n);
  return send('PUT', `${href}/parts/${n}`, { body, more: { 'x-part-sha256': sha256Of(body) }, ...options });
}

/** A file of two parts nobody has, and its upload begun by the author. */
async function begun() {
  const bytes = randomBytes(PART + 1000);
  const file = fileOf(bytes, 'fwdl');
  const { status, upload } = await batch(file);
  assert.equal(status, 'missing');
  return { bytes, file, href: upload.href };
}

const member = async (email, sites) => {
  const value = { role: 'author', live: false, sites };
  const sent = await owner.post('/api/rpc/org.invitations.create', { org: 'default', email, value });
  assert.equal(sent.status, 200, sent.text);
  return signIn(admin, email);
};

before(async () => {
  t = await mediaSites();
  admin = await startAdmin(t.project.file);
  owner = await signIn(admin);
  author = await member('author@example.com', ['a']);
  colleague = await member('colleague@example.com', ['a']);
  outsider = await member('elsewhere@example.com', ['b']);
}, T);
after(async () => {
  await admin?.stop();
  await t?.close();
});

test('a small file goes whole, at the path the batch check names, and becomes an item', T, async () => {
  const bytes = Buffer.from('%PDF-1.7 a manual');
  const file = fileOf(bytes, 'fwdl');
  const missing = await batch(file);
  assert.deepEqual(missing.upload, { href: uploads(`${file.sha256}.fwdl`), method: 'PUT' });
  const stored = await send('PUT', missing.upload.href, { body: bytes });
  assert.deepEqual([stored.status, stored.json], [200, { status: 'present', created: true }]);
  assert.equal((await batch(file)).status, 'present');
  const input = { site: 'a', request: newRequest(), path: 'manuals/session', file: { ...file, original: 'pdf' } };
  const created = await author.post('/api/rpc/media.create', input);
  assert.equal(created.status, 200, created.text);
  assert.equal(created.json.result.data.item.kind, 'file');
});

test('a picture may go the same way', T, async () => {
  const bytes = await sharp({ create: { width: 40, height: 30, channels: 3, background: '#887766' } })
    .jpeg()
    .toBuffer();
  const file = fileOf(bytes, 'jpg');
  const { upload } = await batch(file);
  assert.deepEqual(upload, { href: uploads(`${file.sha256}.jpg`), method: 'PUT' });
  const stored = await send('PUT', upload.href, { body: bytes });
  assert.deepEqual([stored.status, stored.json], [200, { status: 'present', created: true }]);
});

test('a file is judged by the one rule of the catalog, as with a sign-in key', T, async () => {
  const refusals = [
    [{ ext: 'html', bytes: 10 }, 'FILE_FORMAT_UNKNOWN'],
    [{ ext: 'mp4', bytes: 10 }, 'FILE_KIND_NOT_ALLOWED'],
    [{ ext: 'mp3', bytes: 21 * MiB }, 'CONTENT_DATA_TOO_LARGE'],
  ];
  for (const [declared, code] of refusals) {
    const answer = await batch({ sha256: 'a'.repeat(64), ...declared });
    assert.deepEqual([answer.status, answer.code], ['refused', code]);
  }
});

test('a session that ended in the middle of the parts takes none, and the next one goes on', T, async () => {
  const { bytes, file, href } = await begun();
  const first = await sendPart(href, bytes, 1);
  assert.deepEqual([first.status, first.json], [200, { nextPart: 2 }]);

  await expireSessionsOf('author@example.com');
  for (const n of [1, 2]) {
    const refused = await sendPart(href, bytes, n);
    assert.deepEqual([refused.status, refused.json?.error.code], [401, 'UNAUTHENTICATED'], `part ${n}`);
  }

  author = await signIn(admin, 'author@example.com');
  const status = await send('GET', href);
  assert.deepEqual([status.status, status.json.state, status.json.nextPart], [200, 'open', 2]);
  assert.equal((await batch(file)).upload.href, href, 'the batch check names the same upload');
  assert.equal((await sendPart(href, bytes, 2)).status, 200);
  const done = await send('POST', `${href}/complete`);
  assert.deepEqual([done.status, done.json], [200, { status: 'present', created: true }]);
});

async function expireSessionsOf(email) {
  const { accountsFile } = await admin.openAuth();
  const db = new DatabaseSync(path.join(path.dirname(accountsFile), 'auth.sqlite'));
  try {
    const past = new Date(Date.now() - 60_000).toISOString();
    const ended = db.prepare('UPDATE session SET expiresAt = ? WHERE userId IN (SELECT id FROM user WHERE email = ?)');
    assert.ok(ended.run(past, email).changes > 0);
  } finally {
    db.close();
  }
}

test('nobody but the account that began an upload sees, continues, ends or cancels it', T, async () => {
  const { bytes, file, href } = await begun();
  for (const client of [colleague, owner]) {
    const headers = from(client);
    const answers = [
      await send('GET', href, { headers }),
      await sendPart(href, bytes, 1, { headers }),
      await send('POST', `${href}/complete`, { headers }),
      await send('DELETE', href, { headers }),
    ];
    for (const { status, json } of answers) assert.deepEqual([status, json.error.code], [404, 'UPLOAD_UNKNOWN']);
    assert.equal((await batch(file, { client })).status, 'uploading', 'the other one waits');
  }
  assert.equal((await send('GET', href)).json.state, 'open');

  const cancelled = await send('DELETE', href);
  assert.deepEqual([cancelled.status, cancelled.json.state], [200, 'aborted']);
  assert.equal((await sendPart(href, bytes, 1)).status, 410);
  const again = await send('DELETE', href);
  assert.deepEqual([again.status, again.json], [200, cancelled.json], 'cancelled twice: the same answer');
  const unknown = await send('DELETE', uploads(`uploads/up_${'0'.repeat(32)}`));
  assert.deepEqual([unknown.status, unknown.json.error.code], [404, 'UPLOAD_UNKNOWN']);
});

const FAULTS = [
  ['no session', () => ({ origin: admin.origin }), 401, 'UNAUTHENTICATED'],
  ['the cookie without the token', () => ({ cookie: author.cookie, origin: admin.origin }), 403, 'CSRF'],
  ['the token of another session', () => from(author, { 'x-foliwake-csrf': owner.csrf }), 403, 'CSRF'],
  ['another origin', () => from(author, { origin: 'http://evil.example' }), 403, 'ORIGIN_REJECTED'],
  ['a member of another site', () => from(outsider), 403, 'FORBIDDEN'],
];
const small = Buffer.from('small');
const STEPS = {
  'batch check': () => ['POST', uploads('batch'), { operation: 'upload', objects: [fileOf(small, 'fwdl')] }],
  'whole file': () => ['PUT', uploads(`${sha256Of(small)}.fwdl`), small],
  status: (href) => ['GET', href],
  part: (href) => ['PUT', `${href}/parts/1`, small],
  completion: (href) => ['POST', `${href}/complete`],
  cancelling: (href) => ['DELETE', href],
};

test('every step refuses who may not make it', T, async (each) => {
  const { href } = await begun();
  for (const [step, requestOf] of Object.entries(STEPS)) {
    for (const [who, headersOf, status, code] of FAULTS) {
      await each.test(`${step}: ${who} (${code})`, async () => {
        const [method, path, body] = requestOf(href);
        const got = await send(method, path, {
          headers: headersOf(),
          body,
          more: { 'x-part-sha256': sha256Of(small) },
        });
        assert.deepEqual([got.status, got.json?.error.code], [status, code]);
      });
    }
  }
  assert.equal((await send('GET', href)).json.state, 'open', 'nothing of it touched the upload');
  assert.equal((await batch(fileOf(small, 'fwdl'), { operation: 'check' })).status, 'missing');
});

test('a role that only reads the site makes no step', T, async () => {
  const largeChecks = { start: () => 'busy', known: () => null };
  const handle = sessionMediaRoutes({ runtime: t.runtime, largeChecks });
  const id = `up_${'0'.repeat(32)}`;
  for (const [step, requestOf] of Object.entries(STEPS)) {
    const [method, path] = requestOf(uploads(`uploads/${id}`));
    const answer = await answered(handle, { method, path, grant: grantOf('ci') });
    assert.deepEqual([answer.status, answer.json.error.code], [403, 'ROLE_FORBIDS'], step);
  }
});

/** The answer of the routes to a request without a body, asked in process with a grant. */
async function answered(handle, { method, path, grant }) {
  const chunks = [];
  const res = new Writable({
    write(chunk, _encoding, done) {
      chunks.push(chunk);
      done();
    },
  });
  const ended = new Promise((resolve) => res.once('finish', resolve));
  const writeHead = (code) => {
    res.statusCode = code;
    return res;
  };
  Object.assign(res, { headersSent: false, setHeader() {}, setTimeout() {}, writeHead });
  await handle({ method, complete: true, headers: { 'content-length': '0' }, resume() {} }, res, path, grant);
  await ended;
  return { status: res.statusCode, json: JSON.parse(Buffer.concat(chunks).toString()) };
}

test('DELETE cancels an upload and does nothing else', T, async () => {
  const file = fileOf(small, 'fwdl');
  const others = [
    uploads(`${file.sha256}.fwdl`),
    uploads('batch'),
    uploads('uploads/some/parts/1'),
    '/api/sites/a/files/uploads/some',
    '/api/sites/a/media/items/some',
    '/api/sites/a',
    '/api/rpc/media.trash',
  ];
  for (const path of others) {
    const got = await send('DELETE', path, { headers: from(owner) });
    assert.deepEqual([got.status, got.json.error.code], [405, 'METHOD_NOT_ALLOWED'], path);
  }
});

test('the dashboard checks a large stored file itself, and says when it is accepted', T, async () => {
  const bytes = randomBytes(65 * MiB);
  const file = fileOf(bytes, 'fwdl');
  const { store: config } = await t.runtime.siteSettings('a');
  await openStore(config).putCreateOnly(`media/${file.sha256}.fwdl`, bytes);
  assert.equal((await batch(file, { operation: 'check' })).status, 'unverified');
  let answer = await batch(file);
  assert.equal(answer.status, 'verifying');
  while (answer.status === 'verifying') {
    await sleep(answer.retryAfter * 1000);
    answer = await batch(file, { operation: 'check' });
  }
  assert.equal(answer.status, 'present');
});
