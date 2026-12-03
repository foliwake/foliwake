// Hosted branch preview host names `<name>--<site>.<domain>`
// (src/branches/names.ts "site branch hosts"): normalization, reserved
// names, the 63-character DNS-label limit, the hash-suffixed fallback and the
// reserved `<branch>--<site>--<company>` form. Pure functions, no I/O.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  branchLabel,
  isSiteReadableName,
  parseSiteBranchHostLabel,
  readableHostName,
  siteBranchHostLabel,
  siteBranchHostSiteProblem,
  siteFallbackName,
} from '../../dist/branches/index.js';
import { classifyBranchDomainHost } from '@foliwake/origin/hosts';
import { orgHostLabelProblem } from '@foliwake/release-formats/branches';

const DOMAIN = 'example.net';

test('berry-demo on ultra: berry-demo--ultra (readable name owned) or its hash fallback', () => {
  const label = branchLabel('berry-demo');
  assert.equal(siteBranchHostLabel('ultra', label, 'berry-demo'), 'berry-demo--ultra');
  assert.equal(siteBranchHostLabel('ultra', label, null), `${siteFallbackName(label)}--ultra`);
  assert.match(siteFallbackName(label), /^berry-demo-[0-9a-f]{8}$/);
  assert.deepEqual(parseSiteBranchHostLabel('berry-demo--ultra'), { site: 'ultra', org: null, name: 'berry-demo', kind: 'readable', label: null });
  assert.deepEqual(parseSiteBranchHostLabel(`${siteFallbackName(label)}--ultra`), { site: 'ultra', org: null, name: siteFallbackName(label), kind: 'label', label });
});

test('normalization follows the readable host name (slug); case and separators fold', () => {
  for (const branch of ['feature/hero', 'Feature/Hero', 'feature_hero', 'feature--hero', 'feature.hero']) {
    assert.equal(readableHostName(branch), 'feature-hero', branch);
    assert.equal(siteBranchHostLabel('ultra', branchLabel(branch), readableHostName(branch)), 'feature-hero--ultra');
  }
  // Colliding names have distinct fallbacks (sha256 of the exact name).
  const fallbacks = new Set(['feature/hero', 'Feature/Hero', 'feature-hero'].map((b) => siteFallbackName(branchLabel(b))));
  assert.equal(fallbacks.size, 3);
});

test('63-character DNS label limit: longest slug + hash + longest site id fits exactly', () => {
  const branch = `${'x'.repeat(60)}/y`;
  const label = branchLabel(branch);
  const site = 'abcdefghijkl'; // 12, the maximum
  assert.equal(siteBranchHostSiteProblem(site), null);
  const host = siteBranchHostLabel(site, label, null);
  assert.equal(host.length, 63, host);
  assert.ok(parseSiteBranchHostLabel(host));
  assert.match(siteBranchHostSiteProblem('abcdefghijklm'), /at most 12/);
  assert.equal(parseSiteBranchHostLabel(`${'a'.repeat(50)}--abcdefghijklm`), null);
  assert.equal(parseSiteBranchHostLabel(`${'a'.repeat(64)}`), null);
});

test('site ids: [a-z0-9] and single "-", no leading/trailing "-", no "--"', () => {
  for (const ok of ['ultra', 'a', 'gadget-demo', 'x1']) assert.equal(siteBranchHostSiteProblem(ok), null, ok);
  for (const bad of ['', '-a', 'a-', 'a--b', 'Ultra', 'a.b', 'a_b', 12]) assert.ok(siteBranchHostSiteProblem(bad), String(bad));
});

test('reserved names, 2-character names and hash-looking names never stand as readable names', () => {
  for (const name of ['www', 'admin', 'preview', 'demo', 'drupal', 'api']) {
    assert.equal(isSiteReadableName(name), false, name);
    assert.equal(parseSiteBranchHostLabel(`${name}--ultra`), null, name);
  }
  // `ab--ultra` would be a reserved "R-LDH" label (hyphens in positions 3-4, RFC 5891).
  assert.equal(isSiteReadableName('ab'), false);
  assert.equal(parseSiteBranchHostLabel('ab--ultra'), null);
  assert.equal(parseSiteBranchHostLabel('xn--ultra'), null);
  assert.equal(siteBranchHostLabel('ultra', branchLabel('ab'), 'ab'), `${siteFallbackName(branchLabel('ab'))}--ultra`);
  // A readable name ending in -<8 hex> would read as a fallback: that branch uses its own fallback.
  assert.equal(isSiteReadableName('fix-deadbeef'), false);
  assert.equal(siteBranchHostLabel('ultra', branchLabel('fix-deadbeef'), 'fix-deadbeef'), `${siteFallbackName(branchLabel('fix-deadbeef'))}--ultra`);
  assert.equal(parseSiteBranchHostLabel('fix-deadbeef--ultra').kind, 'label');
  // One-character names are fine.
  assert.equal(isSiteReadableName('x'), true);
  assert.equal(parseSiteBranchHostLabel('x--ultra').kind, 'readable');
});

test('<branch>--<site>--<org>: parsed with its org; four parts or a bad org are not hosts', () => {
  assert.deepEqual(parseSiteBranchHostLabel('berry-demo--ultra--acme'), { site: 'ultra', org: 'acme', name: 'berry-demo', kind: 'readable', label: null });
  assert.equal(classifyBranchDomainHost(`berry-demo--ultra--acme.${DOMAIN}`, [DOMAIN]).org, 'acme');
  for (const bad of ['berry-demo--ultra--acme--x', 'berry-demo--ultra--Acme', 'berry-demo--ultra--abcdefghijklm', 'berry-demo--ultra--']) assert.equal(parseSiteBranchHostLabel(bad), null, bad);
  assert.equal(orgHostLabelProblem('default'), null);
  assert.match(orgHostLabelProblem('abcdefghijklm'), /at most 12/);
});

test('with an org every label fits 63 characters; a name that does not fit keeps its exact two-part host, never a cut one', () => {
  const site = 'abcdefghijkl';
  const org = 'abcdefghijkl';
  for (const branch of [`${'x'.repeat(60)}/y`, 'feature/hero', 'a', `${'long-name-'.repeat(8)}`]) {
    const label = branchLabel(branch);
    for (const host of [null, readableHostName(branch)]) {
      const name = siteBranchHostLabel(site, label, host, org);
      assert.ok(name.length <= 63, name);
      const parsed = parseSiteBranchHostLabel(name);
      assert.ok(parsed, name);
      // Whatever form: it names exactly this branch (its full label, or its readable name).
      if (parsed.kind === 'label') assert.equal(parsed.label, label, name);
      else assert.equal(parsed.name, host, name);
    }
  }
  const long = siteBranchHostLabel(site, branchLabel(`${'x'.repeat(60)}/y`), null, org);
  assert.equal(long, `${siteFallbackName(branchLabel(`${'x'.repeat(60)}/y`))}--${site}`, 'two-part, not cut');
  // A collision: two names with the same 8 hex; cut names were identical, these are not.
  const [a, b] = [`${'x'.repeat(30)}20969`, `${'x'.repeat(30)}22322`].map((branch) => branchLabel(branch));
  assert.equal(a.slice(-8), b.slice(-8), 'the colliding pair');
  assert.notEqual(siteBranchHostLabel(site, a, null, org), siteBranchHostLabel(site, b, null, org));
  assert.equal(parseSiteBranchHostLabel(siteBranchHostLabel(site, a, null, org)).label, a);
  assert.equal(parseSiteBranchHostLabel(siteBranchHostLabel(site, b, null, org)).label, b);
  // A readable name that fits is used; with ultra/default there is room for every readable name (40).
  assert.equal(siteBranchHostLabel('ultra', branchLabel('feature/hero'), 'feature-hero', 'default'), 'feature-hero--ultra--default');
});

test('domain routing: one label under the domain, explicit hosts and deeper names are not branch hosts', () => {
  assert.deepEqual(classifyBranchDomainHost(`berry-demo--ultra.${DOMAIN}`, [DOMAIN]), {
    domain: DOMAIN, site: 'ultra', org: null, branchHost: { explicit: true, raw: 'berry-demo', label: null },
  });
  for (const host of [`demo.${DOMAIN}`, `preview.${DOMAIN}`, `admin.${DOMAIN}`, `drupal.${DOMAIN}`, DOMAIN, `a.berry-demo--ultra.${DOMAIN}`, 'berry-demo--ultra.example.test', `berry-demo--.${DOMAIN}`, `--ultra.${DOMAIN}`]) {
    assert.equal(classifyBranchDomainHost(host, [DOMAIN]), null, host);
  }
});
