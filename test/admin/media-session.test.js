// Pictures through a dashboard session, on a real `foliwake admin` and a real site: the session sends originals and
// reads thumbnails and originals by item and version with the rights of its account, only with the session's CSRF header
// from the dashboard's own origin, and reaches nothing by its hash. The uploads for the catalog, which answer a session
// too, have tests of their own (media-upload-session.test.js).
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import path from 'node:path';
import { Writable } from 'node:stream';
import { DatabaseSync } from 'node:sqlite';
import { after, before, test } from 'node:test';

import sharp from 'sharp';

import { sessionMediaRoutes } from '../../dist/http/session-media.js';
import { THUMBNAIL_VERSION } from '../../dist/media/thumbnail.js';
import { fileOf, grantOf, mediaSites, newRequest, placed, png } from '../core/media-site.js';
import { assertPolicy } from '../helpers/download-site.js';
import { SAFE, svgHeaders, svgSign } from '../helpers/svg.js';
import { signIn, startAdmin } from './helpers.js';

let t;
let admin;
let owner;
let author;
let outsider;
let bytes;
let file;
let item;

const uploadPath = ({ sha256, ext }, site = 'a') => `/api/sites/${site}/files/${sha256}.${ext}`;
const thumbPath = ({ id }, { n = 1, profile = 'grid', site = 'a' } = {}) =>
  `/api/sites/${site}/media/items/${id}/versions/${n}/thumb/${profile}`;
const originalPath = ({ id }, { n = 1, site = 'a' } = {}) => `/api/sites/${site}/media/items/${id}/versions/${n}`;

/** One request with exact headers and a binary body. */
async function send(method, path, { headers, body } = {}) {
  const response = await fetch(`${admin.origin}${path}`, { method, headers, ...(body ? { body } : {}) });
  const received = Buffer.from(await response.arrayBuffer());
  return { status: response.status, headers: response.headers, body: received, json: jsonOf(response, received) };
}
const jsonOf = (response, body) =>
  response.headers.get('content-type')?.startsWith('application/json') ? JSON.parse(body.toString()) : null;

/** The headers the dashboard sends; `without` leaves some out, `more` replaces some. */
const from = (client, more = {}) => ({
  cookie: client.cookie,
  origin: admin.origin,
  'x-foliwake-csrf': client.csrf,
  ...more,
});

const member = async (email, sites) => {
  const value = { role: 'author', live: false, sites };
  const sent = await owner.post('/api/rpc/org.invitations.create', { org: 'default', email, value });
  assert.equal(sent.status, 200, sent.text);
  return signIn(admin, email);
};

/** A picture with EXIF of its own, turned on its side by its orientation. */
const photo = () =>
  sharp({ create: { width: 900, height: 600, channels: 3, background: '#887766' } })
    .withExif({ IFD0: { Artist: 'SECRET-ARTIST' } })
    .withMetadata({ orientation: 6 })
    .jpeg()
    .toBuffer();

before(async () => {
  t = await mediaSites();
  admin = await startAdmin(t.project.file);
  owner = await signIn(admin);
  author = await member('author@example.com', ['a']);
  outsider = await member('elsewhere@example.com', ['b']);
  bytes = await photo();
  assert.ok(bytes.includes('SECRET-ARTIST'));
  file = fileOf(bytes, 'jpg');
});
after(async () => {
  await admin?.stop();
  await t?.close();
});

test('an author sends an original, names it, and sees its small pictures', async () => {
  const sent = await send('PUT', uploadPath(file), { headers: from(author), body: bytes });
  assert.deepEqual([sent.status, sent.json], [200, { status: 'present', created: true }]);
  const input = { site: 'a', request: newRequest(), path: 'photo/side', file };
  const created = await author.post('/api/rpc/media.create', input);
  assert.equal(created.status, 200, created.text);
  ({ item } = created.json.result.data);
  for (const [profile, width, height] of [
    ['grid', 213, 320],
    ['detail', 600, 900],
  ]) {
    const { status, headers, body } = await send('GET', thumbPath(item, { profile }), { headers: from(author) });
    assert.equal(status, 200);
    const meta = await sharp(body).metadata();
    assert.deepEqual([meta.format, meta.width, meta.height], ['webp', width, height], 'as it is shown, never larger');
    assert.equal(meta.exif, undefined);
    assert.ok(!body.includes('SECRET-ARTIST'));
    assert.equal(headers.get('cache-control'), 'private, no-cache');
    assert.equal(headers.get('cross-origin-resource-policy'), 'same-origin');
  }
});

test('a browser that has the picture is asked for its right again, and sent nothing twice', async () => {
  const first = await send('GET', thumbPath(item), { headers: from(author) });
  const again = { 'if-none-match': first.headers.get('etag') };
  const kept = await send('GET', thumbPath(item), { headers: from(author, again) });
  assert.deepEqual([kept.status, kept.body.length], [304, 0]);
  const refused = await send('GET', thumbPath(item), { headers: from(outsider, again) });
  assert.deepEqual([refused.status, refused.json.error.code], [403, 'FORBIDDEN']);
});

const ROUTES = {
  upload: () => ['PUT', uploadPath(file), bytes],
  thumbnail: () => ['GET', thumbPath(item), undefined],
  original: () => ['GET', originalPath(item), undefined],
};
const FAULTS = [
  ['no session', () => ({ origin: admin.origin }), 401, 'UNAUTHENTICATED'],
  ['the cookie without the token', () => ({ cookie: author.cookie, origin: admin.origin }), 403, 'CSRF'],
  ['the token of another session', () => from(author, { 'x-foliwake-csrf': owner.csrf }), 403, 'CSRF'],
  ['another origin', () => from(author, { origin: 'http://evil.example' }), 403, 'ORIGIN_REJECTED'],
  ['a member of another site', () => from(outsider), 403, 'FORBIDDEN'],
];
for (const [route, requestOf] of Object.entries(ROUTES)) {
  for (const [who, headersOf, status, code] of FAULTS) {
    test(`${route}: ${who} is refused (${code})`, async () => {
      const [method, path, body] = requestOf();
      const got = await send(method, path, { headers: headersOf(), body });
      assert.deepEqual([got.status, got.json?.error.code], [status, code]);
    });
  }
}

test('an original comes as it was uploaded, as a file to save under a name of its own', async () => {
  const got = await send('GET', originalPath(item), { headers: from(author) });
  assert.equal(got.status, 200);
  assert.equal(fileOf(got.body).sha256, file.sha256, 'the very bytes');
  const expected = {
    'content-disposition': 'attachment; filename="side-v1.jpg"',
    'content-length': String(bytes.length),
    'content-type': 'application/octet-stream',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'cross-origin-resource-policy': 'same-origin',
  };
  const told = Object.fromEntries(Object.keys(expected).map((name) => [name, got.headers.get(name)]));
  assert.deepEqual(told, expected);
  assert.equal(got.headers.get('access-control-allow-origin'), null);
});

test('a damaged original is said to be one, as a file and as a picture, without its key', async () => {
  const db = new DatabaseSync(path.join(t.project.root, 'storage/site-a/foliwake-store.sqlite'));
  const record = (value) =>
    db.prepare('UPDATE objects SET sha256 = ? WHERE key = ?').run(value, `private/${file.sha256}.jpg`).changes;
  try {
    assert.equal(record('0'.repeat(64)), 1);
    for (const at of [originalPath(item), thumbPath(item, { profile: 'detail' })]) {
      const got = await send('GET', at, { headers: from(author) });
      assert.deepEqual([got.status, got.json.error.code], [404, 'MEDIA_ORIGINAL_MISSING'], at);
      assert.match(got.json.error.message, /cannot be read/);
      assert.doesNotMatch(got.body.toString(), /private\//);
    }
  } finally {
    record(file.sha256);
    db.close();
  }
});

const PDF = Buffer.from('%PDF-1.7 a manual');

test('a file to download has no small picture, also for a browser that says it has one', async () => {
  const { id, file: stored } = await placed(t, 'manuals/engine', PDF, { original: 'pdf' });
  const download = { id, sha256: stored.sha256 };
  for (const profile of ['grid', 'detail']) {
    const etag = `"${THUMBNAIL_VERSION}-${profile}-${download.sha256}"`;
    for (const more of [{}, { 'if-none-match': etag }, { 'if-none-match': '*' }]) {
      const got = await send('GET', thumbPath(download, { profile }), { headers: from(author, more) });
      assert.deepEqual([got.status, got.json?.error.code], [422, 'MEDIA_KIND_UNSUPPORTED'], JSON.stringify(more));
      assert.equal(got.headers.get('etag'), null);
    }
  }
  const original = await send('GET', originalPath(download), { headers: from(author, { 'if-none-match': '*' }) });
  assert.deepEqual([original.status, original.body], [200, PDF]);
  assertPolicy(
    { headers: { ...Object.fromEntries(original.headers), 'content-disposition': 'attachment' } },
    'by item and version',
  );
  assert.equal(original.headers.get('content-disposition'), 'attachment; filename="engine-v1.pdf"');
});

test('the limit of originals counts an account', async () => {
  const handle = sessionMediaRoutes({ runtime: t.runtime, originalsPerMinute: 1 });
  const asked = async (role) => {
    const response = new Writable({ write: (chunk, encoding, done) => done() });
    const writeHead = (code) => (response.statusCode = code);
    Object.assign(response, { headersSent: false, setHeader() {}, setTimeout() {}, writeHead });
    await handle({ method: 'GET', complete: true, headers: {} }, response, originalPath(item), grantOf(role));
    return response.statusCode;
  };
  assert.deepEqual([await asked('author'), await asked('author'), await asked('admin')], [200, 429, 200]);
});

test('no route of a session reads bytes by their hash or takes a data file of a source', async () => {
  const text = Buffer.from('{}');
  const others = [
    ['GET', uploadPath(file)],
    ['PUT', uploadPath(fileOf(text, 'json')), text],
    ['POST', '/api/sites/a/files/batch', text],
    ['GET', '/api/sites/a/files/uploads/some'],
    ['PUT', '/api/sites/a/files/uploads/some/parts/1', text],
    ['POST', '/api/sites/a/files/uploads/some/complete'],
    ['GET', uploadPath(file).replace('/files/', '/media/files/')],
    ['GET', '/api/sites/a/media/files/batch'],
    ['POST', '/api/sites/a/media/files/uploads/some'],
    ['GET', originalPath(item, { n: 2 })],
    ['GET', originalPath({ id: file.sha256.slice(0, 40) })],
    ['PUT', originalPath(item), text],
    ['GET', thumbPath(item, { profile: 'original' })],
    ['GET', thumbPath({ id: file.sha256.slice(0, 40) })],
    ['GET', thumbPath(item, { n: 2 })],
  ];
  for (const [method, path, body] of others) {
    const got = await send(method, path, { headers: from(owner), body });
    assert.equal(got.status, 404, `${method} ${path}: ${got.body}`);
  }
});

test('a body that is not the declared picture is refused as with a sign-in key', async () => {
  const other = await png(5, 5, '#123456');
  const got = await send('PUT', uploadPath(fileOf(bytes, 'jpg')), { headers: from(author), body: other });
  assert.deepEqual([got.status, got.json.error.code], [422, 'UPLOAD_HASH_MISMATCH']);
});

test('many thumbnails at once are all answered', async () => {
  const answers = await Promise.all(
    Array.from({ length: 24 }, () => send('GET', thumbPath(item, { profile: 'detail' }), { headers: from(author) })),
  );
  assert.deepEqual([...new Set(answers.map(({ status }) => status))], [200]);
});

test('an SVG is its own small picture, with the policy that lets it run and load nothing', async () => {
  const drawing = svgSign();
  const sent = await send('PUT', uploadPath(fileOf(drawing, 'svg')), { headers: from(author), body: drawing });
  assert.equal(sent.status, 200);
  const input = { site: 'a', request: newRequest(), path: 'signs/stop', file: fileOf(drawing, 'svg') };
  const created = await author.post('/api/rpc/media.create', input);
  const { item: sign } = created.json.result.data;
  for (const profile of ['grid', 'detail']) {
    const { status, headers, body } = await send('GET', thumbPath(sign, { profile }), { headers: from(author) });
    assert.equal(status, 200);
    assert.deepEqual(svgHeaders(headers), SAFE);
    assert.ok(body.equals(drawing));
    const again = from(author, { 'if-none-match': headers.get('etag') });
    const unchanged = await send('GET', thumbPath(sign, { profile }), { headers: again });
    assert.equal(unchanged.status, 304);
    assert.deepEqual(
      svgHeaders(unchanged.headers).slice(1),
      SAFE.slice(1),
      'its policy, with the type of what is kept',
    );
  }
});
