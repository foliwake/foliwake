// Branch names, labels and keys.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, test } from 'node:test';

import {
  branchLabel,
  branchNameProblem,
  branchRefKey,
  isValidBranchName,
  isValidLabel,
  selectionKey,
} from '../../dist/branches/index.js';
import { branchHostOf } from '@foliwake/origin/server';

const hash8 = (name) => createHash('sha256').update(name).digest('hex').slice(0, 8);

describe('branch names and labels', () => {
  test('label = slug + "--" + first 8 hex of sha256(name)', () => {
    assert.equal(branchLabel('main'), `main--${hash8('main')}`);
    assert.equal(branchLabel('feature/hero'), `feature-hero--${hash8('feature/hero')}`);
    assert.equal(branchLabel('Feature/Hero_V2.1'), `feature-hero-v2-1--${hash8('Feature/Hero_V2.1')}`);
  });

  test('feature/hero and feature-hero share a slug but not a label', () => {
    const a = branchLabel('feature/hero');
    const b = branchLabel('feature-hero');
    assert.equal(a.split('--')[0], b.split('--')[0]);
    assert.notEqual(a, b);
    assert.notEqual(branchLabel('Main'), branchLabel('main'), 'names are compared exactly, case included');
    assert.notEqual(branchRefKey(a), branchRefKey(b));
  });

  test('labels are DNS-safe, at most 50 characters and never contain "--" in the slug', () => {
    for (const name of ['a', 'x'.repeat(100), `${'a'.repeat(39)}/b`, 'a--b', 'a__b', 'release/2026.10', 'UPPER/case']) {
      const label = branchLabel(name);
      assert.ok(isValidLabel(label), `${name} -> ${label}`);
      assert.ok(label.length <= 50, label);
      assert.match(label, /^[a-z0-9][a-z0-9-]*--[0-9a-f]{8}$/);
      assert.ok(!label.split('--')[0].endsWith('-'), label);
      assert.equal(label.split('--').length, 2, label);
    }
  });

  test('valid Git-style names', () => {
    for (const name of ['main', 'feature/hero', 'feature-hero', 'fix_1', 'release/2026.10', 'a', 'A/b/c', 'x'.repeat(100)]) {
      assert.equal(branchNameProblem(name), null, name);
      assert.ok(isValidBranchName(name));
    }
  });

  test('invalid and traversal-like names are rejected', () => {
    for (const name of [
      '', ' ', '../main', 'a/../b', '..', 'a..b', '/abs', 'a//b', 'a/', 'a.', 'a.lock', 'a/b.lock', 'a/b.lock/c',
      '.hidden', 'a/.git', '-x', '_x', 'a b', 'a\\b', 'a%2fb', 'a?b', 'a#b', 'a:b', 'a\0b', 'ä', 'x'.repeat(101),
      null, undefined, 42, ['main'],
    ]) {
      assert.notEqual(branchNameProblem(name), null, JSON.stringify(name));
      if (typeof name === 'string') assert.throws(() => branchLabel(name), TypeError);
    }
  });

  test('keys only accept well-formed labels and selection IDs', () => {
    const label = branchLabel('feature/hero');
    assert.equal(branchRefKey(label), `branches/${label}/ref.json`);
    assert.equal(selectionKey(label, `sel_${'0'.repeat(32)}`), `branches/${label}/selections/sel_${'0'.repeat(32)}.json`);
    for (const bad of ['feature/hero', '../x--12345678', 'x--1234567', 'X--12345678', '-x--12345678', 'a---b--12345678']) {
      assert.throws(() => branchRefKey(bad), TypeError, bad);
    }
    assert.throws(() => selectionKey(label, '../ref'), TypeError);
  });

  test('preview Host parsing: only <label>.localhost selects a branch', () => {
    const label = branchLabel('feature/hero');
    assert.deepEqual(branchHostOf(`${label}.localhost:8081`), { explicit: true, raw: label, label });
    assert.deepEqual(branchHostOf(`${label.toUpperCase()}.LOCALHOST`), { explicit: true, raw: label, label });
    assert.deepEqual(branchHostOf(`${label}.localhost.:8081`), { explicit: true, raw: label, label });
    for (const host of ['127.0.0.1:8081', 'localhost:8081', 'localhost', '[::1]:8081', '', undefined]) {
      assert.equal(branchHostOf(host).explicit, false, String(host));
    }
    for (const host of ['feature/hero.localhost', 'nope.localhost:1', 'a.b--12345678.localhost', '.localhost']) {
      const parsed = branchHostOf(host);
      assert.equal(parsed.explicit, true, host);
      assert.equal(parsed.label, null, host);
    }
  });
});
