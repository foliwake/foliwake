// A source's failed update in plain words on Sources (admin-ui/src/screens/sources/source-failure.ts): what
// happened and what to do by code (the code itself stays in the details), when a source blocks every preview,
// and which job a source's card still shows. Times are left unknown so the texts do not depend on today.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { importSource } from './ts-source.js';

const { blocksPreviews, cardJob, syncFailureText } = await importSource('screens/sources/source-failure.ts');

const failed = (code, selected = null) => ({
  failed: true,
  at: '2026-12-05T09:48:00Z',
  reason: `${code}: the latest sync (attempt 2) was not accepted`,
  code,
  attempt: 2,
  selected,
});
const source = ({ enabled = true, mode = 'snapshot', sync = 'never' } = {}) => ({
  id: 'demo-git',
  enabled,
  mode,
  states: { sync },
});
const job = (state, finishedAt = '2026-12-05T09:48:05Z') => ({ id: 'j1', sources: ['demo-git'], state, finishedAt });

describe('source failure', () => {
  test('a rate limit says what happened and what to do, without the code', () => {
    const text = syncFailureText(failed('SOURCE_RATE_LIMITED'));
    assert.match(text, /^The source’s host is limiting requests from this server\. Try again later; .*access token/);
    assert.match(text, /Nothing from this source has been fetched yet\.$/);
    assert.doesNotMatch(text, /SOURCE_|attempt/);
  });

  test('an unknown code points at the details; a kept copy is named', () => {
    const text = syncFailureText(failed('SOURCE_SOMETHING_NEW', { at: null }));
    assert.match(text, /^The latest update was not accepted; its details are under “Connection and troubleshooting”\./);
    assert.match(text, /The preview keeps the copy fetched at an unknown time\.$/);
  });

  test('only an enabled snapshot source that never got a copy blocks the previews', () => {
    assert.equal(blocksPreviews(source({ sync: failed('SOURCE_RATE_LIMITED') })), true);
    assert.equal(blocksPreviews(source({ sync: failed('SOURCE_RATE_LIMITED', { at: null }) })), false, 'a kept copy');
    assert.equal(blocksPreviews(source({ enabled: false, sync: failed('SOURCE_RATE_LIMITED') })), false, 'paused');
    assert.equal(blocksPreviews(source()), false, 'never fetched, never failed');
  });

  test('a card shows its source’s job until the source is paused or updated again elsewhere', () => {
    const ops = (j) => ({ jobs: [j] });
    const sync = failed('SOURCE_RATE_LIMITED');
    assert.equal(cardJob(ops(job('failed')), source({ sync })).id, 'j1');
    assert.equal(
      cardJob(ops(job('failed')), source({ enabled: false, sync })),
      null,
      'paused: the old failure is not news',
    );
    assert.equal(cardJob(ops(job('running', null)), source({ enabled: false, sync })).id, 'j1', 'a running job stays');
    const later = { ...sync, at: '2026-12-05T10:30:00Z' };
    assert.equal(cardJob(ops(job('failed')), source({ sync: later })), null, 'a newer update (the CLI) replaces it');
    assert.equal(cardJob({ jobs: [] }, source({ sync })), null);
  });
});
