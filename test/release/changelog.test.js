// CHANGELOG.md as a release reads it, and the list that servers get from it.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, test } from 'node:test';

import { allReleases, contradicts, parseFeed } from '../../dist/engine-updates/feed.js';
import { MAX_FEED_BYTES } from '../../dist/engine-updates/request.js';
import { compareNumbers, parseChangelog } from '../../tools/release/changelog.mjs';
import { MAX_BYTES, feedText } from '../../tools/release/feed.mjs';
import { commitOf } from './world.js';

const NEWEST = '## 9.10.0 (2027-02-01)\n\n### Breaking\n\n- This.\n\n### Fixed\n\n- That.\n';
const OLDER = '## 9.9.0 (2027-01-12)\n\n### Security\n\n- A fix.\n';

test('the sections with a number, with their notes and what they mean for servers', () => {
  const [newest, older, ...others] = parseChangelog(
    `# Changelog\n\nText.\n\n## Unreleased\n\n- Later.\n\n${NEWEST}\n${OLDER}`,
  );
  assert.equal(others.length, 0);
  assert.deepEqual(newest, {
    number: '9.10.0',
    date: '2027-02-01',
    notes: '### Breaking\n\n- This.\n\n### Fixed\n\n- That.',
    security: false,
    breaking: true,
  });
  assert.deepEqual([older.number, older.security, older.breaking], ['9.9.0', true, false]);
  assert.ok(compareNumbers('9.10.0', '9.9.0') > 0);
});

test('this repository asks for no release: its CHANGELOG.md has no section with a number', () => {
  const text = readFileSync(new URL('../../CHANGELOG.md', import.meta.url), 'utf8');
  assert.deepEqual(parseChangelog(text), []);
});

test('what is not well formed is refused, and the message names it', () => {
  const wrong = [
    ['## v9.9.0 (2027-01-12)\n\n### Fixed\n\n- x', /"v9\.9\.0 \(2027-01-12\)" is not a title/],
    ['## 9.9.0\n\n### Fixed\n\n- x', /"9\.9\.0" is not a title/],
    ['## 9.9.0-rc.1 (2027-01-12)\n\n### Fixed\n\n- x', /is not a title/],
    ['## 9.9.0 (2027-02-30)\n\n### Fixed\n\n- x', /is not a title/],
    ['## 9.9.0 (2027-01-12)\n', /9\.9\.0 does not begin with a heading/],
    ['## 9.9.0 (2027-01-12)\n\nText.\n\n### Fixed\n\n- x', /9\.9\.0 does not begin with a heading/],
    ['## 9.9.0 (2027-01-12)\n\n### Changed\n\n- x', /9\.9\.0 has other headings/],
    ['## 9.9.0 (2027-01-12)\n\n### Fixed\n\n- x\n\n### New\n\n- y', /in another order/],
    ['## 9.9.0 (2027-01-12)\n\n### New\n\n### Fixed\n\n- y', /says nothing under "New"/],
    [`${OLDER}\n${NEWEST}`, /9\.9\.0 stands above 9\.10\.0/],
    [`${NEWEST}\n${NEWEST}`, /9\.10\.0 stands above 9\.10\.0/],
    [`${NEWEST}\n## Unreleased\n`, /"Unreleased" is not a title/],
  ];
  for (const [text, message] of wrong) assert.throws(() => parseChangelog(text), message, text);
});

describe('releases.json', () => {
  const releaseAt = (position, more = {}) => ({
    number: `9.${position}.0`,
    date: '2027-01-12',
    position,
    commit: commitOf(position),
    security: false,
    breaking: false,
    ...more,
  });
  const history = (count, more = () => ({})) =>
    Array.from({ length: count }, (_, index) => releaseAt(count - index, more(count - index)));

  test('is what the server reads: all of a short history, the newest of a long one with its last security release', () => {
    assert.equal(MAX_BYTES, MAX_FEED_BYTES);
    const short = parseFeed(feedText(history(30)));
    assert.deepEqual([short.releases.length, short.complete, short.latestSecurity], [30, true, null]);
    const long = parseFeed(feedText(history(45, (position) => ({ security: position === 3 || position === 5 }))));
    assert.deepEqual([long.releases.length, long.complete], [30, false]);
    assert.deepEqual([long.releases[0].number, long.latestSecurity.number], ['9.45.0', '9.5.0']);
    assert.equal(allReleases(long).length, 31);
  });

  test('of each next release never contradicts the one before', () => {
    const isSecurity = (position) => ({ security: position % 7 === 0, breaking: position % 5 === 0 });
    for (let count = 1; count < 60; count++) {
      const [known, next] = [count, count + 1].map((each) => parseFeed(feedText(history(each, isSecurity))));
      assert.equal(contradicts(next, known), false, `${count}`);
    }
  });

  test('that readers would not take is refused', () => {
    assert.throws(() => feedText(history(300), 300), /would be larger than 65536 bytes/);
  });
});
