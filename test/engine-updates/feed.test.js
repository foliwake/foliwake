// The list of releases is used whole or not at all.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { parseFeed } from '../../dist/engine-updates/feed.js';
import { feedOf, release } from './helpers.js';

const parse = (feed) => parseFeed(JSON.stringify(feed));
const NEWEST = release('9.10.0', 60);
const OLDER = release('9.9.0', 50);
const SECURITY = release('9.8.1', 41, { security: true });

test('a right list is read, also with fields of a later version of it', () => {
  const feed = feedOf([NEWEST, OLDER, SECURITY]);
  assert.deepEqual(parse(feed), feed);
  assert.deepEqual(parse({ ...feed, later: 1, releases: [{ ...NEWEST, later: 1 }, OLDER, SECURITY] }), feed);
});

test('a security release that the list no longer has is named beside it', () => {
  const feed = feedOf([NEWEST, OLDER], { latestSecurity: SECURITY, complete: false });
  assert.deepEqual(parse(feed), feed);
});

test('anything wrong in it refuses all of it', () => {
  const one = (change) => feedOf([{ ...NEWEST, ...change }, OLDER]);
  const wrong = {
    'no JSON object': 'text',
    'another version': { ...feedOf([NEWEST]), version: 2 },
    'no releases': feedOf([]),
    'no flag of completeness': { ...feedOf([NEWEST]), complete: undefined },
    'a number with a prefix': one({ number: 'v9.10.0' }),
    'a prerelease': one({ number: '9.10.0-rc.1' }),
    'a date that does not exist': one({ date: '2027-02-30' }),
    'a time instead of a date': one({ date: '2027-01-12T00:00:00Z' }),
    'a position in text': one({ position: '60' }),
    'a short commit': one({ commit: 'aaaaaaa' }),
    'a flag in text': one({ security: 'false' }),
    'notes elsewhere': one({ notes: 'https://example.com/releases/tag/v9.10.0' }),
    'notes of another release': one({ notes: OLDER.notes }),
    'the oldest first': feedOf([OLDER, NEWEST]),
    'a release twice': feedOf([NEWEST, NEWEST]),
    'a higher number at a lower position': feedOf([release('9.9.0', 60), release('9.10.0', 50)]),
    'a listed security release that is not named': feedOf([NEWEST, SECURITY], { latestSecurity: null }),
    'other facts of the named security release': feedOf([NEWEST, SECURITY], {
      latestSecurity: { ...SECURITY, date: '2027-01-11' },
    }),
    'the named one not marked as security': feedOf([NEWEST, SECURITY], {
      latestSecurity: { ...SECURITY, security: false },
    }),
    'an unlisted one with a higher number': feedOf([NEWEST, OLDER], {
      latestSecurity: release('9.11.0', 41, { security: true }),
      complete: false,
    }),
    'an older security release named instead': feedOf([{ ...NEWEST, security: true }, SECURITY], {
      latestSecurity: SECURITY,
    }),
    'a security release missing from a complete list': feedOf([NEWEST], { latestSecurity: SECURITY }),
    'a newest security release that is none': feedOf([NEWEST], { latestSecurity: OLDER, complete: false }),
    'an unlisted one newer than the oldest listed': feedOf([NEWEST, OLDER], {
      latestSecurity: release('9.9.1', 55, { security: true }),
      complete: false,
    }),
  };
  for (const [what, feed] of Object.entries(wrong)) assert.equal(parse(feed), null, what);
  assert.equal(parseFeed('{"version":1'), null);
});

test('too many entries are refused before any is looked at', () => {
  const many = Array.from({ length: 301 }, () => ({}));
  assert.equal(parse({ ...feedOf([NEWEST]), releases: many }), null);
});
