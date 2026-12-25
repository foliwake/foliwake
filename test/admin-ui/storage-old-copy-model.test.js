// The words of a cancelled move and of the kept old copy without a browser: what a cancel deleted, refs put
// back and refs left alone, where the old copy is and since when, a key variable not set, Move back's label,
// what a removal deleted, and when the removal may be sent, from the synthetic answers of
// storage-old-copy-routes.js and storage-routes.js.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { CANCEL_MOVES, CANCEL_OPS, REFUSALS, REMOVE_OPS, REMOVE_PLANS } from './storage-old-copy-routes.js';
import { OLD_COPY, SUMMARIES } from './storage-routes.js';
import { importSource } from './ts-source.js';

const texts = await importSource('screens/storage/run/old-copy-texts.ts');

test('a cancelled move: when, what it deleted, and where the site still is', () => {
  const move = CANCEL_MOVES.cancelled;
  assert.match(texts.cancelledHeadline(move), /^The move to Cloudflare R2 was cancelled today at \d\d:\d\d\.$/);
  const line = texts.cancelledLine('learn', move, CANCEL_OPS.done.result);
  assert.equal(line, '1,284 files it had added there were deleted. learn still uses this server’s disk.');
  const one = texts.cancelledLine('learn', move, { ...CANCEL_OPS.done.result, deleted: 1 });
  assert.match(one, /^1 file it had added there was deleted\./);
  assert.equal(texts.cancelledLine('learn', move, null), 'learn still uses this server’s disk.', 'not read yet');
});

test('refs put back and refs left alone are said only when there are any', () => {
  const result = CANCEL_OPS.refsLeft.result;
  assert.equal(texts.refsLeftLine(result), '3 refs were changed by someone else and left alone.');
  assert.equal(texts.refsRestoredLine(result), '2 refs of the old copy were put back as they were.');
  const one = { ...result, refsLeftChanged: 1, refsRestored: 1 };
  assert.equal(texts.refsLeftLine(one), '1 ref was changed by someone else and left alone.');
  assert.equal(texts.refsRestoredLine(one), '1 ref of the old copy was put back as it was.');
  assert.equal(texts.refsLeftLine(CANCEL_OPS.done.result), null);
  assert.equal(texts.refsRestoredLine(CANCEL_OPS.done.result), null);
  assert.equal(texts.refsLeftLine(null), null);
});

test('the old copy: where, how much and since when; its bucket or folder only when core shows it', () => {
  assert.match(
    texts.oldCopyLine(OLD_COPY),
    /^3,912 files, 2\.4 GB on this server’s disk, folder \/data\/storage\/foliwake-default-learn, as it was today/,
  );
  assert.equal(texts.oldCopyPlace(SUMMARIES.movedBack.previous), 'Cloudflare R2, bucket foliwake-learn2');
  assert.equal(texts.oldCopyPlace(SUMMARIES.memberMoved.previous), 'this server’s disk');
  assert.equal(texts.moveBackLabel(OLD_COPY), 'Move back to this server’s disk…');
  assert.equal(texts.moveBackLabel(SUMMARIES.movedBack.previous), 'Move back to Cloudflare R2…');
});

test('a key variable of the old copy not set is noticed; local disk has none', () => {
  assert.equal(texts.oldCopyKeysMissing(SUMMARIES.movedBack.previous), true);
  assert.equal(texts.oldCopyKeysMissing({ keys: { keyId: 'set', secret: 'set' } }), false);
  assert.equal(texts.oldCopyKeysMissing(OLD_COPY), false);
});

test('what a removal deleted', () => {
  assert.equal(
    texts.removedLine(REMOVE_OPS.done.result),
    'The old copy was removed: 3,912 files deleted from this server’s disk.',
  );
});

test('the removal is sent only for a plan core would accept and the site ID typed', () => {
  const ready = { state: 'ready', plan: REMOVE_PLANS.plain };
  assert.equal(texts.removeWhyNot({ state: 'loading' }, 'learn'), 'Reading the old copy…');
  assert.equal(texts.removeWhyNot({ state: 'failed', message: 'x' }, 'learn'), 'Read the old copy first.');
  assert.equal(texts.removeWhyNot(ready, ''), 'Type the site ID first.');
  assert.equal(texts.removeWhyNot(ready, 'lear'), 'Type the site ID first.');
  assert.equal(texts.removeWhyNot(ready, ' learn '), null, 'spaces around it do not count');
  const refused = { state: 'ready', plan: { ...REMOVE_PLANS.plain, problem: REFUSALS.previousForeign } };
  assert.equal(texts.removeWhyNot(refused, 'learn'), 'The old copy can’t be removed now.');
});
