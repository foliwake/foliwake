// The strip of Pages (admin-ui/src/screens/pages/strip-state.ts): the register line's segments by state and
// the one action that changes with it.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { importSource } from './ts-source.js';

const { actionNote, liveSegment, sourcesSegment, stripAction } = await importSource('screens/pages/strip-state.ts');

const facts = (over = {}) => ({
  one: { state: 'none', waiting: 0, notes: [] },
  two: { state: 'ready', differing: 0 },
  three: { state: 'live' },
  previewFailed: false,
  sourceHeldUp: false,
  ...over,
});
const action = (over = {}) => ({
  hasPreview: true,
  awaitsPages: false,
  previewRunning: false,
  publishRunning: false,
  differing: 0,
  selected: 0,
  waiting: 0,
  updateOffered: false,
  publishing: 0,
  ...over,
});

describe('Pages strip', () => {
  test('segments say the state by colour, stroke and label', () => {
    assert.deepEqual(sourcesSegment(facts()), { state: 'done', label: null });
    assert.deepEqual(sourcesSegment(facts({ one: { state: 'pending', waiting: 4, notes: [] } })), {
      state: 'waiting',
      label: '4 edits',
    });
    assert.deepEqual(sourcesSegment(facts({ sourceHeldUp: true })), { state: 'held', label: 'Held up' });
    assert.deepEqual(sourcesSegment(facts({ previewFailed: true })), { state: 'failed', label: 'Preview failed' });
    assert.deepEqual(sourcesSegment(facts({ two: { state: 'none', differing: 0 } })), { state: 'none', label: null });
    assert.deepEqual(liveSegment(facts({ two: { state: 'ready', differing: 3 } })), {
      state: 'waiting',
      label: '3 to publish',
    });
    assert.deepEqual(liveSegment(facts({ three: { state: 'publishing' } })), {
      state: 'running',
      label: 'Publishing…',
    });
  });

  test('one action, changing with the state', () => {
    assert.deepEqual(stripAction(action({ hasPreview: false })), { kind: 'first' });
    assert.deepEqual(
      stripAction(action({ hasPreview: false, awaitsPages: true })),
      { kind: 'send' },
      'not pressed here',
    );
    assert.equal(actionNote({ kind: 'send' }, 'Project pages'), 'Waiting for your pages.');
    assert.deepEqual(stripAction(action({ waiting: 4, updateOffered: true })), { kind: 'update', count: 4 });
    assert.deepEqual(stripAction(action({ differing: 3, selected: 2, waiting: 4, updateOffered: true })), {
      kind: 'publish',
      count: 2,
    });
    assert.deepEqual(stripAction(action({ publishRunning: true, publishing: 3 })), { kind: 'publishing', count: 3 });
    assert.deepEqual(stripAction(action({ previewRunning: true, differing: 3 })), { kind: 'updating' });
    assert.equal(stripAction(action()), null, 'nothing waiting: no action');
    assert.equal(actionNote(null, null), 'Nothing waiting to publish.');
    assert.equal(actionNote({ kind: 'first' }, 'Lessons'), 'Builds from Lessons.');
  });

  test('the note while pages are chosen for the storage graph: only publishing waits for that', () => {
    const chosen = (kind) => actionNote({ kind, count: 2 }, 'Lessons', true);
    assert.match(chosen('publish'), /choosing pages for the storage graph/);
    for (const kind of ['first', 'update', 'updating', 'publishing']) {
      assert.equal(chosen(kind), actionNote({ kind, count: 2 }, 'Lessons'), kind);
    }
  });
});
