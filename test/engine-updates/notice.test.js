// What the owner is told, for each image that a server can follow.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { followedImage } from '../../dist/engine-updates/followed-image.js';
import { noticeOf } from '../../dist/engine-updates/notice.js';
import { feedOf, release } from './helpers.js';

const IMAGE = 'ghcr.io/foliwake/foliwake';
const DIGEST = `sha256:${'b'.repeat(64)}`;
const follow = (image, instance = 'main-site') =>
  followedImage({ FOLIWAKE_IMAGE: image, ...(instance === null ? {} : { FOLIWAKE_INSTANCE: instance }) });

describe('the image that a server follows', () => {
  test('by its tag', () => {
    const instance = 'main-site';
    assert.deepEqual(follow(`${IMAGE}:latest`), { kind: 'latest', instance });
    assert.deepEqual(follow(IMAGE), { kind: 'latest', instance });
    assert.deepEqual(follow(`${IMAGE}:9.8`), { kind: 'line', instance, line: '9.8' });
    assert.deepEqual(follow(`${IMAGE}:main`), { kind: 'main' });
    assert.deepEqual(follow(`${IMAGE}:9.8.7`), { kind: 'pinned', to: '9.8.7' });
    assert.deepEqual(follow(`${IMAGE}:sha-0123abc`), { kind: 'pinned', to: 'sha-0123abc' });
    assert.deepEqual(follow(`${IMAGE}@${DIGEST}`), { kind: 'pinned', to: 'sha256:bbbbbbbbbbbb' });
    assert.deepEqual(follow(`${IMAGE}:latest@${DIGEST}`), { kind: 'pinned', to: 'sha256:bbbbbbbbbbbb' });
  });

  test('is unknown when it is another image, or `foliwake docker` does not manage the server', () => {
    const others = ['', 'foliwake:test', `example.com/foliwake/foliwake:latest`, `${IMAGE}-own:latest`, `${IMAGE}:own`];
    for (const image of [...others, `docker.io/${IMAGE}:latest`, DIGEST]) {
      assert.deepEqual(follow(image), { kind: 'unknown' }, image);
    }
    for (const instance of [null, '', 'Main', '../x', '-x', 'a b']) {
      assert.deepEqual(follow(`${IMAGE}:latest`, instance), { kind: 'unknown' }, String(instance));
    }
  });
});

const NEWEST = release('9.9.0', 60);
const PATCH = release('9.8.7', 50);
const RUNNING = release('9.8.6', 40);
const named = ({ number, date, notes }) => ({ number, date, notes });
const command = 'foliwake docker update main-site';
const adviceOf = (tag, releases, position = 40) =>
  noticeOf(feedOf(releases), position, follow(`${IMAGE}:${tag}`)).advice;

describe('the notice', () => {
  const latest = follow(`${IMAGE}:latest`);

  test('is silent when the running engine has the newest release', () => {
    const feed = feedOf([{ ...NEWEST, security: true }, RUNNING]);
    for (const image of ['latest', '9.9', 'main', '9.9.0', 'own']) {
      assert.equal(noticeOf(feed, 60, follow(`${IMAGE}:${image}`)), null);
      assert.equal(noticeOf(feed, 65, follow(`${IMAGE}:${image}`)), null);
    }
  });

  test('names the newest release and the command for `latest`', () => {
    assert.deepEqual(noticeOf(feedOf([NEWEST, PATCH, RUNNING]), 40, latest), {
      newest: named(NEWEST),
      breaking: 'no',
      security: null,
      advice: { kind: 'update', command },
    });
  });

  test('for a line: its newest patch, or that none is known', () => {
    const line = { kind: 'line', line: '9.8', command };
    assert.deepEqual(adviceOf('9.8', [NEWEST, PATCH, RUNNING]), {
      ...line,
      newest: { number: '9.8.7', hasSecurity: true },
    });
    assert.deepEqual(adviceOf('9.8', [NEWEST, RUNNING]), { ...line, newest: null });
    // 9.8 is not the line of 9.80.
    assert.deepEqual(adviceOf('9.8', [release('9.80.0', 70), RUNNING]), { ...line, newest: null });
  });

  test('for a line: whether its patch has the security fix', () => {
    const fixed = { ...NEWEST, security: true };
    assert.deepEqual(adviceOf('9.8', [fixed, PATCH, RUNNING]).newest, { number: '9.8.7', hasSecurity: false });
    const patched = [NEWEST, { ...PATCH, security: true }, RUNNING];
    assert.deepEqual(adviceOf('9.8', patched).newest, { number: '9.8.7', hasSecurity: true });
  });

  test('for a line: its patch with the fix counts, also when only `latestSecurity` names it', () => {
    const fix = release('9.8.7', 45, { security: true, breaking: true });
    const feed = feedOf([release('9.10.0', 70), NEWEST], { latestSecurity: fix, complete: false });
    const { advice, breaking, security } = noticeOf(feed, 40, follow(`${IMAGE}:9.8`));
    assert.deepEqual(advice.newest, { number: '9.8.7', hasSecurity: true });
    assert.deepEqual([breaking, security.number], ['yes', '9.8.7']);
  });

  test('for development and for an exact image: no command', () => {
    assert.deepEqual(adviceOf('main', [NEWEST, RUNNING]), { kind: 'main' });
    assert.deepEqual(adviceOf('9.8.6', [NEWEST, RUNNING]), { kind: 'pinned', to: '9.8.6' });
  });

  test('without a known image or position: only that a release exists', () => {
    const feed = feedOf([{ ...NEWEST, security: true, breaking: true }, RUNNING]);
    const expected = { newest: named(NEWEST), breaking: 'unknown', security: null, advice: { kind: 'unknown' } };
    assert.deepEqual(noticeOf(feed, 40, { kind: 'unknown' }), expected);
    assert.deepEqual(noticeOf(feed, null, latest), expected);
  });

  test('breaking changes of every release after the running one count; a gap in the list is unknown', () => {
    const breaking = { ...PATCH, breaking: true };
    const breakingOf = (releases, position, more) => noticeOf(feedOf(releases, more), position, latest).breaking;
    assert.equal(breakingOf([NEWEST, breaking, RUNNING], 40), 'yes');
    assert.equal(breakingOf([NEWEST, breaking, RUNNING], 50), 'no');
    assert.equal(breakingOf([NEWEST, PATCH], 40, { complete: false }), 'unknown');
    assert.equal(breakingOf([NEWEST, breaking], 40, { complete: false }), 'yes');
    assert.equal(breakingOf([NEWEST, PATCH], 55, { complete: false }), 'no');
  });

  test('a security release that the running engine lacks, also one that the list no longer has', () => {
    const security = release('9.8.5', 30, { security: true });
    const securityAt = (position, feed) => noticeOf(feed, position, latest).security;
    const listed = feedOf([NEWEST, PATCH, RUNNING, security]);
    assert.deepEqual(securityAt(29, listed), named(security));
    assert.equal(securityAt(30, listed), null);
    const unlisted = feedOf([NEWEST, PATCH], { latestSecurity: security, complete: false });
    assert.deepEqual(securityAt(29, unlisted), named(security));
    assert.equal(securityAt(40, unlisted), null);
  });
});
