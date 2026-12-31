// Which build of the engine this is: the text for people, a file that is missing or damaged, and what caches use.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { readEngineIdentity } from '../../dist/shared/engine-identity.js';
import { parseEngineBuild, versionText } from '../../dist/shared/engine-version.js';

const COMMIT = `27abf9a${'0'.repeat(33)}`;
const BUILD = '1a2b3c4d5e6f';
const main = (position, release = null) => ({ kind: 'main', commit: COMMIT, position, release });
const release = { kind: 'release', commit: COMMIT, position: 40, release: { number: '9.8.7', position: 40 } };
const development = { kind: 'development', commit: null, position: null, release: null };

const textOf = (build) => versionText(parseEngineBuild(JSON.stringify(build)), BUILD);

test('the version as people read it', () => {
  const published = { number: '9.8.7', position: 40 };
  assert.equal(textOf(release), '9.8.7');
  assert.equal(textOf(main(52, published)), '9.8.7 + 12 commits (27abf9a)');
  assert.equal(textOf(main(41, published)), '9.8.7 + 1 commit (27abf9a)');
  assert.equal(textOf(main(40, published)), '9.8.7');
  assert.equal(textOf(main(52)), 'unreleased (27abf9a)');
  assert.equal(textOf(development), `development build ${BUILD}`);
  assert.equal(versionText(development, null), 'development build');
  assert.equal(versionText(null, BUILD), `unknown version (build ${BUILD})`);
});

const DAMAGED = {
  'not JSON': '{"kind":"main"',
  'an empty file': '',
  null: 'null',
  'an unknown kind': JSON.stringify({ ...main(5), kind: 'nightly' }),
  'a short commit': JSON.stringify({ ...main(5), commit: '27abf9a' }),
  'no position': JSON.stringify({ ...main(5), position: null }),
  'a position in text': JSON.stringify({ ...main(5), position: '5' }),
  'position 0': JSON.stringify(main(0)),
  'a field nobody knows': JSON.stringify({ ...main(5), channel: 'x' }),
  'a release after the build': JSON.stringify(main(5, { number: '9.8.7', position: 6 })),
  'a release without its number': JSON.stringify({ ...release, release: null }),
  'a release at another position': JSON.stringify({ ...release, position: 41 }),
  'a number that is none': JSON.stringify(main(5, { number: 'v9.8', position: 4 })),
  'a development build with a position': JSON.stringify({ ...development, position: 5 }),
};

test('damaged text is no identity', () => {
  for (const [what, text] of Object.entries(DAMAGED)) assert.equal(parseEngineBuild(text), null, what);
});

describe('the identity of an engine folder', () => {
  let root;
  const identityWith = (text) => {
    const file = path.join(root, 'version.json');
    if (text === null) rmSync(file, { force: true });
    else writeFileSync(file, text);
    return readEngineIdentity(root);
  };
  before(() => {
    root = mkdtempSync(path.join(os.tmpdir(), 'foliwake-engine-identity-'));
    mkdirSync(path.join(root, 'dist'));
    writeFileSync(path.join(root, 'dist/.build-stamp'), `${BUILD}${'0'.repeat(52)} packages\n`);
  });
  after(() => rmSync(root, { recursive: true, force: true }));

  test('an official build has its commit and position', () => {
    const { version, commit, position } = identityWith(JSON.stringify(main(52)));
    assert.deepEqual({ version, commit, position }, { version: 'unreleased (27abf9a)', commit: COMMIT, position: 52 });
  });

  test('a checkout and a local image claim neither', () => {
    const expected = { version: `development build ${BUILD}`, build: BUILD, commit: null, position: null };
    assert.deepEqual(identityWith(null), expected);
    assert.deepEqual(identityWith(JSON.stringify(development)), expected);
  });

  test('a damaged file stops nothing and claims nothing', () => {
    const expected = { version: `unknown version (build ${BUILD})`, build: BUILD, commit: null, position: null };
    for (const [what, text] of Object.entries(DAMAGED)) assert.deepEqual(identityWith(text), expected, what);
  });

  test('the build, which caches use, is the same whatever the file says', () => {
    for (const text of [null, JSON.stringify(main(1)), JSON.stringify(release), 'damaged']) {
      assert.equal(identityWith(text).build, BUILD);
    }
  });
});
