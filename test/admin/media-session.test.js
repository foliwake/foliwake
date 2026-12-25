// Pictures through a dashboard session, on a real `foliwake admin` and a real site: the session sends originals and reads
// thumbnails with the rights of its account, only with the session's CSRF header from the dashboard's own origin, and
// reaches no original and no other route of the files API.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

import sharp from 'sharp';

import { fileOf, mediaSites, newRequest, png } from '../core/media-site.js';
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

test('no route of a session sends an original or takes another file', async () => {
  const text = Buffer.from('{}');
  const others = [
    ['GET', uploadPath(file)],
    ['PUT', uploadPath(fileOf(text, 'json')), text],
    ['POST', '/api/sites/a/files/batch', text],
    ['GET', `/api/sites/a/media/items/${item.id}/versions/1`],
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
