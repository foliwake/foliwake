// Times and names on History (admin-ui/src/screens/history/format.ts): publication times always carry the
// zone, and a version name follows the server's rules (src/history/names.ts validateName).
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { importSource } from './ts-source.js';

process.env.TZ = 'Europe/Berlin';
const { EVENTS, ZONE, formatWhen, nameProblem, shortWhen, versionPrefix } =
  await importSource('screens/history/format.ts');

describe('History times', () => {
  test('a time names the browser zone and its offset', () => {
    assert.equal(ZONE, 'Europe/Berlin');
    assert.equal(formatWhen('2026-10-23T16:05:00Z'), '23 Oct 2026, 18:05 (Europe/Berlin, UTC+02:00)');
    assert.equal(formatWhen('2026-12-01T08:30:00Z'), '1 Dec 2026, 09:30 (Europe/Berlin, UTC+01:00)');
  });

  test('the short form leaves the zone out, and an unreadable time is shown as given', () => {
    assert.equal(shortWhen('2026-10-23T16:05:00Z'), '23 Oct 2026, 18:05');
    assert.equal(formatWhen('not a time'), 'not a time');
    assert.equal(shortWhen('not a time'), 'not a time');
  });

  test('every event has a label', () => {
    assert.equal(EVENTS.content_publish, 'Content published');
    assert.equal(EVENTS.unknown, 'Published');
    assert.equal(EVENTS.site_migration, 'Frontend code released (pages rebuilt)', 'not "Whole site migrated"');
    assert.equal(versionPrefix({ generation: 4 }), 'Version 4 · ', 'one noun for a published release');
    assert.equal(versionPrefix({ generation: null }), '');
  });
});

describe('version names', () => {
  test('a name is one line of ordinary text within the limit', () => {
    assert.equal(nameProblem('  Before the redesign ', 120), null);
    assert.equal(nameProblem('   ', 120), 'Enter a name for this version.');
    assert.equal(nameProblem('abcd', 3), 'Use at most 3 characters.');
    assert.equal(nameProblem('😀😀😀', 3), null, 'the limit counts code points');
    const plain = 'Use a single line of ordinary text (no control or text-direction characters).';
    assert.equal(nameProblem('two\nlines', 120), plain);
    assert.equal(nameProblem('right‮left', 120), plain);
  });
});
