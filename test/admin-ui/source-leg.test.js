// The first leg of the strip per source on Sources (admin-ui/src/screens/sources/source-leg.ts): one status
// per source, and what needs the reader said once (a rate limit held up with «Add a token», a failure with
// its file).
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { importSource } from './ts-source.js';

process.env.TZ = 'Europe/Berlin';
const { sourceAttention, sourceLeg } = await importSource('screens/sources/source-leg.ts');

const now = new Date('2026-12-05T12:00:00+01:00');
const at = (hhmm) => `2026-12-05T${hhmm}:00+01:00`;
const source = (sync, over = {}) => ({
  id: 'git',
  plugin: 'git-markdown',
  enabled: true,
  mode: 'snapshot',
  states: { plugin: 'installed', sync },
  ...over,
});
const failed = (code, hhmm) => ({ failed: true, at: at(hhmm), reason: `${code}: it stopped.`, code, selected: null });

describe('source legs', () => {
  test('one status per source, by what it is now', () => {
    const done = { snapshot: 's', at: at('09:45'), items: 3, errors: 0 };
    assert.deepEqual(sourceLeg(source(done), null, null, now), {
      state: 'done',
      title: 'Updated 09:45',
      note: 'today',
    });
    assert.deepEqual(sourceLeg(source(failed('SOURCE_RATE_LIMITED', '09:45')), null, null, now), {
      state: 'held',
      title: 'Held up',
      note: 'since 09:45',
    });
    assert.equal(sourceLeg(source(failed('SOURCE_INVALID', '09:58')), null, null, now).state, 'failed');
    assert.equal(sourceLeg(source('never', { enabled: false }), null, null, now).title, 'Paused');
    assert.equal(
      sourceLeg(source('never', { plugin: 'cli-push', pushed: false }), null, null, now).title,
      'Nothing sent yet',
    );
    assert.equal(sourceLeg(source('never'), null, { state: 'running', stage: 'fetch' }, now).state, 'running');
  });

  test('what needs the reader: a rate limit asks for a token; a failed update names its file', () => {
    const held = sourceAttention(source(failed('SOURCE_RATE_LIMITED', '09:45')), null, now);
    assert.equal(held.tone, 'held');
    assert.equal(held.action, 'token');
    assert.match(held.text, /not updated after 09:45/);
    const plain = sourceAttention(source(failed('SOURCE_UNAUTHORIZED', '09:58')), null, now);
    assert.doesNotMatch(plain.text, /SOURCE_UNAUTHORIZED/);
    const problem = {
      severity: 'error',
      message: 'content/notes.md has no title.',
      hint: 'Add title: Notes.',
      url: 'https://x',
    };
    const job = { state: 'failed', problems: [problem] };
    assert.deepEqual(sourceAttention(source(failed('SOURCE_INVALID', '09:58')), job, now), {
      tone: 'failed',
      text: 'content/notes.md has no title. Add title: Notes.',
      action: 'file',
      url: 'https://x',
    });
    assert.equal(
      sourceAttention(source(failed('SOURCE_INVALID', '09:58'), { enabled: false }), null, now),
      null,
      'paused: no news',
    );
  });
});
