// The cases every store's bounded read (readBounded) must answer alike: bytes at the ceiling, too large by one byte,
// missing, empty, a ceiling of 0, and a ceiling far above the object.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';

import { readBounded } from '@foliwake/versioned-repository/store';

export const CEILING = 64 * 1024;

/** The common cases, on any store that `fill(key, bytes)` writes to. */
export async function assertsBounds(store, fill) {
  const body = randomBytes(CEILING);
  await fill('at-ceiling', body);
  await fill('over', randomBytes(CEILING + 1));
  await fill('empty', Buffer.alloc(0));
  const at = await readBounded(store, 'at-ceiling', CEILING);
  assert.deepEqual([at.status, at.body.equals(body), typeof at.token], ['ok', true, 'string']);
  assert.deepEqual(await readBounded(store, 'over', CEILING), { status: 'too_large', size: CEILING + 1 });
  assert.deepEqual(await readBounded(store, 'none', CEILING), { status: 'missing' });
  assert.equal((await readBounded(store, 'empty', CEILING)).body.byteLength, 0);
  assert.equal((await readBounded(store, 'empty', 0)).body.byteLength, 0);
  assert.deepEqual(await readBounded(store, 'at-ceiling', 0), { status: 'too_large', size: CEILING });
  const small = await readBounded(store, 'at-ceiling', CEILING * 4);
  assert.ok(small.body.equals(body), 'a ceiling far above the object reads it whole');
}
