// CHANGELOG.md as a release reads it, and the list that servers get from it.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { allReleases, parseFeed } from '../../dist/engine-updates/feed.js';
import { MAX_FEED_BYTES } from '../../dist/engine-updates/request.js';
import { compareNumbers, parseChangelog } from '../../tools/release/changelog.mjs';
import { MAX_BYTES, feedText } from '../../tools/release/feed.mjs';
import { commitOf } from './world.js';

const NEWEST = '## 9.10.0 (2027-02-01)\n\n### Breaking\n\n- This.\n\n### Fixed\n\n- That.\n';
const OLDER = '## 9.9.0 (2027-01-12)\n\n### Security\n\n- A fix.\n';

/** Where a changelog begins, before anything was released. */
const EMPTY = '# Changelog\n\nThere is no numbered release yet.\n\n## Unreleased\n\n- Later: see\n#123.\n';

test('the sections with a number, with their notes and what they mean for servers', () => {
  const [newest, older, ...others] = parseChangelog(
    `# Changelog\n\nText.\n\n## Unreleased\n\n- Later.\n\n${NEWEST}\n${OLDER}`,
  );
  assert.equal(others.length, 0);
  assert.deepEqual(newest, {
    number: '9.10.0',
    isGivenUp: false,
    date: '2027-02-01',
    notes: '### Breaking\n\n- This.\n\n### Fixed\n\n- That.',
    security: false,
    breaking: true,
  });
  assert.deepEqual([older.number, older.security, older.breaking], ['9.9.0', true, false]);
  assert.ok(compareNumbers('9.10.0', '9.9.0') > 0);
});

test('a changelog without a numbered section asks for no release', () => {
  assert.deepEqual(parseChangelog(EMPTY), []);
  assert.deepEqual(parseChangelog('# Changelog\n'), []);
});

test('a number that was given up keeps its place, without notes of its own', () => {
  const text = `${EMPTY}\n${NEWEST}\n## 9.9.1 (not released)\n\nIts run stopped.\n\n${OLDER}`;
  const [, givenUp, older] = parseChangelog(text);
  assert.deepEqual([givenUp, older.number], [{ number: '9.9.1', isGivenUp: true }, '9.9.0']);
  const withNotes = '## 9.9.1 (not released)\n\n### Security\n\n- A fix.\n';
  assert.throws(() => parseChangelog(withNotes), /9\.9\.1 is not released: move its headings into the release/);
});

test('a heading that Markdown and this reader could take differently is refused, with its line', () => {
  const ambiguous = [
    ' ### Security',
    '    ### Security',
    '\t### Security',
    '###Security',
    '###\tSecurity',
    '#### Security',
    '# Security',
    '##',
    '- ### Security',
    '1. ### Security',
    '> ### Security',
    'Security\n---',
    'Security\n===',
    '<h3>Security</h3>',
    '<!--\n### Security\n-->',
    '  ```',
    '- ```',
  ];
  for (const text of ambiguous) {
    const changelog = `## 9.9.0 (2027-01-12)\n\n### Fixed\n\n- x\n\n${text}\n\n- A fix.\n`;
    assert.throws(() => parseChangelog(changelog), /^Error: CHANGELOG\.md, line [78]: /, text);
    assert.throws(() => parseChangelog(`# Changelog\n\n## Unreleased\n\n${text}\n`), /CHANGELOG\.md, line/, text);
  }
});

test('what looks like a heading in a block of code is text; a block without an end is refused', () => {
  const code = '```sh\n# a comment\n### Security\n## 1.0.0\n```\n';
  const text = `## 9.9.0 (2027-01-12)\n\n### Fixed\n\n${code}\n---\n\n<https://example.com>\n`;
  const [section] = parseChangelog(text);
  assert.equal(section.security, false);
  assert.match(section.notes, /### Security\n## 1\.0\.0/);
  assert.throws(() => parseChangelog(text.replace('```\n\n---', '---')), /a block of code \(```\) has no end/);
  const [old] = parseChangelog(text.replaceAll('\n', '\r'));
  assert.equal(old.notes, section.notes);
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

  test('is what the server reads: a short history whole, a long one with its last security release', () => {
    assert.equal(MAX_BYTES, MAX_FEED_BYTES);
    const short = parseFeed(feedText(history(30)));
    assert.deepEqual([short.releases.length, short.complete, short.latestSecurity], [30, true, null]);
    const long = parseFeed(feedText(history(45, (position) => ({ security: position === 3 || position === 5 }))));
    assert.deepEqual([long.releases.length, long.complete], [30, false]);
    assert.deepEqual([long.releases[0].number, long.latestSecurity.number], ['9.45.0', '9.5.0']);
    assert.equal(allReleases(long).length, 31);
  });

  test('that readers would not take is refused', () => {
    assert.throws(() => feedText(history(300), 300), /would be larger than 65536 bytes/);
  });
});
