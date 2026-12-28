// Recordings and videos for the players of the dashboard, on a real `foliwake admin`: an element sends the session's
// cookie and no CSRF header, so the browser's own word that a page of this origin plays it stands in its place. Nothing
// else comes without the header, and rights are asked as ever.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, describe, test } from 'node:test';

import { fileOf, mediaSites, newRequest, placed, png } from '../core/media-site.js';
import { recording } from '../helpers/recording.js';
import { MOVING_SQUARE } from '../helpers/video.js';
import { PLAYERS_AT_ONCE } from '../../dist/http/download-bound.js';
import { request, signIn, startAdmin, waitFor } from './helpers.js';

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
  items.long = (await placed(t, 'voice/long', recording(500), { ext: 'mp3' })).id;
  items.page = (await placed(t, 'files/page', Buffer.from('<script>1</script>'), { original: 'html' })).id;
  items.renamed = (await placed(t, 'files/renamed', recording(1), { original: 'mp3' })).id;
  items.video = (await placed(t, 'films/turn', MOVING_SQUARE, { ext: 'mp4' })).id;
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
    for (const element of ['audio', 'video']) {
      const got = await play(versionOf(items[name]), { 'Sec-Fetch-Dest': element });
      assert.deepEqual([got.status, got.json.error.code], [422, 'MEDIA_KIND_UNSUPPORTED'], `${name} ${element}`);
    }
  }
});

test('a video element gets a video and an audio element a recording, neither the other', async () => {
  const asked = async (element, name) => {
    const got = await play(versionOf(items[name]), { 'Sec-Fetch-Dest': element, Range: 'bytes=0-1' });
    return [got.status, got.status === 206 ? got.headers['content-type'] : got.json.error.code];
  };
  assert.deepEqual(await asked('video', 'video'), [206, 'video/mp4']);
  assert.deepEqual(await asked('audio', 'recording'), [206, 'audio/mpeg']);
  assert.deepEqual(await asked('audio', 'video'), [422, 'MEDIA_KIND_UNSUPPORTED']);
  assert.deepEqual(await asked('video', 'recording'), [422, 'MEDIA_KIND_UNSUPPORTED']);
  assert.deepEqual(await asked('track', 'video'), [403, 'CSRF'], 'no other element is a player');
  const { headers, status } = await owner.get(versionOf(items.video), { 'X-Foliwake-Player': '1', Range: 'bytes=0-0' });
  assert.deepEqual([status, headers['content-type']], [206, 'video/mp4'], 'the dashboard asks in its place');
  const saved = await owner.get(versionOf(items.video));
  assert.equal(saved.headers['content-type'], 'application/octet-stream', 'any other request gets a file to save');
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

/** A player that takes the first bytes and then no more, as a browser with a full buffer does. */
const heldUp = (path) =>
  new Promise((resolve, reject) => {
    const headers = { Host: `127.0.0.1:${admin.port}`, Cookie: owner.cookie, ...PLAYER, Range: 'bytes=0-' };
    const asked = http.get({ host: '127.0.0.1', port: admin.port, path, headers }, (response) => {
      response.on('error', () => {});
      response.pause();
      resolve({ status: response.statusCode, leave: () => asked.destroy() });
    });
    asked.on('error', reject);
  });

describe('as many players as may play at once', () => {
  const players = [];
  after(() => players.forEach(({ leave }) => leave()));

  test('one more is refused, and the dashboard is told why', async () => {
    for (let n = 0; n < PLAYERS_AT_ONCE; n += 1) players.push(await heldUp(versionOf(items.long)));
    assert.deepEqual([...new Set(players.map(({ status }) => status))], [206]);
    const refused = await play(versionOf(items.recording));
    const diagnosed = await owner.get(versionOf(items.recording), { Range: 'bytes=0-0', 'X-Foliwake-Player': '1' });
    for (const got of [refused, diagnosed]) {
      assert.deepEqual([got.status, got.json.error.code], [503, 'PLAYERS_BUSY']);
      assert.match(got.headers['retry-after'], /^[1-9]\d*$/);
    }
  });

  test('a download still has a place, of the same file too', async () => {
    for (const name of ['page', 'long']) assert.equal((await owner.get(versionOf(items[name]))).status, 200, name);
  });

  test('one that leaves makes room for the next', async () => {
    players.pop().leave();
    const hasRoom = async () => (await play(versionOf(items.recording))).status === 200;
    await waitFor(hasRoom, 'the place of the player that left is free');
  });

  test('the header of the dashboard alone opens nothing', async () => {
    const headers = { Cookie: owner.cookie, 'Sec-Fetch-Site': 'same-origin', 'X-Foliwake-Player': '1' };
    const got = await request(admin, { path: versionOf(items.recording), headers });
    assert.deepEqual([got.status, got.json.error.code], [403, 'CSRF']);
  });
});
