// Overview's «Needs attention» (admin-ui/src/screens/overview-attention.ts): a paused source's old failures
// leave the list, and a failed preview reads in plain words.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { importSource } from './ts-source.js';

const { attentionItems } = await importSource('screens/overview-attention.ts');

const notSynced = {
  at: '2026-12-05T09:48:00Z',
  outcome: 'failed',
  step: null,
  code: 'SOURCE_NOT_SYNCED',
  message:
    'source "demo-git" (git-markdown) has no selected snapshot; run `foliwake source sync --source demo-git` first.',
  release: null,
  origin: 'dashboard',
};
const site = (enabled) => ({
  id: 'demo',
  binding: { status: 'bound' },
  sources: [
    { id: 'content', displayName: 'Project pages', enabled: true, stale: false },
    { id: 'demo-git', displayName: 'Demo articles', enabled, stale: true },
  ],
});
const view = (lastAttempt) => ({ available: true, lastAttempt, live: null });
const texts = (items) => items.map((item) => item.text);

describe('needs attention', () => {
  test('an enabled failing source and the preview it blocks are listed, in plain words', () => {
    const items = texts(attentionItems(site(true), view(notSynced), null));
    assert.equal(items[0], 'The latest update of “Demo articles” failed.');
    assert.match(
      items[1],
      /^The last preview update failed: source "demo-git" \(git-markdown\) has no selected snapshot/,
    );
    assert.doesNotMatch(items.join(' '), /SOURCE_/);
  });

  test('once the source is paused, neither its failure nor the preview it blocked is listed', () => {
    assert.deepEqual(attentionItems(site(false), view(notSynced), null), []);
  });

  test('a failed preview with an author problem shows the problem, unless its sources are all paused', () => {
    const problem = {
      source: 'demo-git',
      message: 'The source’s host is limiting requests from this server, so nothing new was fetched.',
    };
    const attempt = { ...notSynced, code: 'SOURCE_RATE_LIMITED', message: 'raw', problems: [problem] };
    assert.deepEqual(texts(attentionItems(site(true), view(attempt), null)).slice(1), [
      `The last preview update failed: ${problem.message}`,
    ]);
    assert.deepEqual(attentionItems(site(false), view(attempt), null), []);
  });
});
