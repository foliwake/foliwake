// A recording for the player of the dashboard, on a real `foliwake admin`: an `<audio>` element sends the session's
// cookie and no CSRF header, so the browser's own word that a page of this origin plays it stands in its place. Nothing
// else comes without the header, and rights are asked as ever.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { fileOf, mediaSites, newRequest, placed, png } from '../core/media-site.js';
import { recording } from '../helpers/recording.js';
import { request, signIn, startAdmin } from './helpers.js';

const MP3 = recording(2);
const PLAYER = { 'Sec-Fetch-Site': 'same-origin', 'Sec-Fetch-Dest': 'audio', 'Sec-Fetch-Mode': 'no-cors' };

let t;
let admin;
let owner;
let outsider;
const items = {};

const versionOf = (id) => `/api/sites/a/media/items/${id}/versions/1`;
/** A request as an element sends it: the cookie, and no header of the dashboard. */
const play = (path, more = {}, client = owner, method = 'GET') =>
  request(admin, { method, path, headers: { Cookie: client.cookie, ...PLAYER, ...more } });

before(async () => {
  t = await mediaSites();
  items.recording = (await placed(t, 'voice/greeting', MP3, { ext: 'mp3' })).id;
  items.page = (await placed(t, 'files/page', Buffer.from('<script>1</script>'), { original: 'html' })).id;
  items.renamed = (await placed(t, 'files/renamed', recording(1), { original: 'mp3' })).id;
  items.film = (await placed(t, 'files/film', Buffer.from('a film'), { original: 'mp4' })).id;
  const file = await t.upload('a', await png(8, 8, '#336699'));
  const made = await t.author.media.create({ site: 'a', request: newRequest(), path: 'files/picture', file });
  items.picture = made.item.id;
  admin = await startAdmin(t.project.file);
  owner = await signIn(admin);
  const value = { role: 'author', live: false, sites: ['b'] };
  await owner.post('/api/rpc/org.invitations.create', { org: 'default', email: 'elsewhere@example.com', value });
  outsider = await signIn(admin, 'elsewhere@example.com');
});
after(async () => {
  await admin?.stop();
  await t?.close();
});

test('it plays: the part a player asks for, as a recording', async () => {
  const { status, headers } = await play(versionOf(items.recording), { Range: 'bytes=0-1' });
  assert.deepEqual([status, headers['content-type']], [206, 'audio/mpeg']);
  assert.deepEqual([headers['content-range'], headers['content-length']], [`bytes 0-1/${MP3.length}`, '2']);
  assert.equal(headers['access-control-allow-origin'], undefined);
});

test('nothing but a recording is played, whatever its author called it', async () => {
  for (const name of ['page', 'renamed', 'film', 'picture']) {
    const got = await play(versionOf(items[name]));
    assert.deepEqual([got.status, got.json.error.code], [422, 'MEDIA_KIND_UNSUPPORTED'], name);
  }
});

describe('without the CSRF header', () => {
  const OTHERS = {
    'a page of another host of the domain': { 'Sec-Fetch-Site': 'same-site' },
    'a page of another site': { 'Sec-Fetch-Site': 'cross-site' },
    'an address typed or opened from outside': { 'Sec-Fetch-Site': 'none' },
    'an image of the dashboard': { 'Sec-Fetch-Dest': 'image' },
    'a page opened there': { 'Sec-Fetch-Dest': 'document' },
    'a foreign origin beside the word of the browser': { Origin: 'http://evil.example' },
  };
  for (const [who, more] of Object.entries(OTHERS)) {
    test(`${who} is refused`, async () => {
      const got = await play(versionOf(items.recording), { ...more, Range: 'bytes=0-1' });
      assert.deepEqual([got.status, got.json.error.code], [403, 'CSRF']);
    });
  }

  test('a browser that does not say who asks is refused', async () => {
    const headers = { Cookie: owner.cookie, Range: 'bytes=0-1' };
    const got = await request(admin, { path: versionOf(items.recording), headers });
    assert.deepEqual([got.status, got.json.error.code], [403, 'CSRF']);
  });

  test('a player has no other route', async () => {
    const { sha256, ext } = fileOf(MP3, 'mp3');
    const at = {
      thumbnail: `${versionOf(items.picture)}/thumb/grid`,
      hash: `/api/sites/a/files/${sha256}.${ext}`,
      core: '/api/rpc/media.list',
    };
    for (const [name, path] of Object.entries(at)) {
      assert.deepEqual([(await play(path)).status, name], [403, name]);
    }
    assert.equal((await play(versionOf(items.recording), {}, owner, 'POST')).status, 403);
  });
});

test('a player needs a session, and the right to read the site', async () => {
  const signedOut = await play(versionOf(items.recording), {}, { cookie: '' });
  assert.deepEqual([signedOut.status, signedOut.json.error.code], [401, 'UNAUTHENTICATED']);
  for (const Range of ['bytes=0-1', 'bytes=999999999-']) {
    const refused = await play(versionOf(items.recording), { Range }, outsider);
    assert.deepEqual([refused.status, refused.json.error.code], [403, 'FORBIDDEN'], Range);
    assert.equal(refused.headers['content-range'], undefined, 'not even the size is told');
  }
});
