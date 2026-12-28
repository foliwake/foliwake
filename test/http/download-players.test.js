// Players among the downloads of a server process (src/http/download-bound.ts): they get some of its places and never
// all, the places and the bytes held are no more than without them, and whatever ends a player gives its place back.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { DOWNLOADS_AT_ONCE, DownloadBound, PLAYERS_AT_ONCE } from '../../dist/http/download-bound.js';

const PLAYER = true;

/** Work that stays on its way until it is ended or fails. */
function begun(bound, isPlayer = false) {
  let end;
  let fail;
  const open = new Promise((resolve, reject) => {
    end = resolve;
    fail = reject;
  });
  const done = bound
    .run(() => open, isPlayer)
    .then(
      () => 'sent',
      (error) => error.code ?? error.message,
    );
  return { end, fail, done };
}
const times = (n, make) => Array.from({ length: n }, make);
const isRoom = (bound, isPlayer = false) =>
  bound
    .run(async () => 'sent', isPlayer)
    .catch((error) => (assert.ok(error.detail.retryAfter > 0), `${error.status} ${error.code}`));

test('players leave places to the downloads', async () => {
  const bound = new DownloadBound();
  assert.ok(PLAYERS_AT_ONCE < DOWNLOADS_AT_ONCE);
  const players = times(PLAYERS_AT_ONCE, () => begun(bound, PLAYER));
  assert.equal(await isRoom(bound, PLAYER), '503 PLAYERS_BUSY');
  const downloads = times(DOWNLOADS_AT_ONCE - PLAYERS_AT_ONCE, () => begun(bound));
  assert.equal(await isRoom(bound), '503 DOWNLOADS_BUSY', 'all together are no more than before');
  players[0].end();
  await players[0].done;
  assert.equal(await isRoom(bound, PLAYER), 'sent');
  for (const { end } of [...players, ...downloads]) end();
  await Promise.all([...players, ...downloads].map(({ done }) => done));
});

test('a player has no place of its own: downloads may have them all', async () => {
  const bound = new DownloadBound(2, 100, 1);
  const downloads = times(2, () => begun(bound));
  assert.equal(await isRoom(bound, PLAYER), '503 DOWNLOADS_BUSY');
  for (const { end } of downloads) end();
  await Promise.all(downloads.map(({ done }) => done));
  assert.equal(await isRoom(bound, PLAYER), 'sent');
});

test('one that fails, or was refused for its bytes, gives its place back', async () => {
  const bound = new DownloadBound(4, 100, 1);
  const failing = begun(bound, PLAYER);
  failing.fail(new Error('gone'));
  assert.equal(await failing.done, 'gone');
  const large = begun(bound);
  const holding = bound.run(async (hold) => (hold(60), large.done));
  const refused = await bound.run(async (hold) => hold(60), PLAYER).catch(({ code }) => code);
  assert.equal(refused, 'DOWNLOADS_BUSY');
  large.end();
  await holding;
  assert.equal(await isRoom(bound, PLAYER), 'sent');
});
