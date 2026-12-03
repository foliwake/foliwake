// The gateway's coarse filter for `<branch>--<site>.example.com`
// (deploy/branch-previews/Caddyfile.branch-previews, `@branch header_regexp`)
// against the origin's own rule (classifyBranchDomainHost): every host the
// origin can route must pass the gateway; explicit hosts and deeper names
// never match the wildcard's branch route. The pattern uses only RE2 syntax
// (Caddy is Go), which JavaScript evaluates the same way for these inputs.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

import { branchLabel, siteBranchHostLabel } from '../../dist/branches/index.js';
import { classifyBranchDomainHost } from '@foliwake/origin/hosts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const caddyfile = readFileSync(path.join(ROOT, 'deploy/branch-previews/Caddyfile.branch-previews'), 'utf8');
const pattern = /@branch header_regexp branchhost Host (\S+)/.exec(caddyfile)?.[1];
const DOMAIN = 'example.com';

test('the Caddyfile declares the branch matcher without RE2-incompatible constructs', () => {
  assert.ok(pattern, 'matcher found');
  assert.doesNotMatch(pattern, /\(\?[=!<]/, 'no lookaround (RE2 has none)');
  assert.doesNotMatch(pattern, /\\[1-9]/, 'no backreferences');
});

test('every host the origin routes passes the gateway; explicit hosts and deeper names do not', () => {
  const re = new RegExp(pattern);
  const branches = ['berry-demo', 'feature/hero', 'x', 'ab', 'fix-deadbeef', `${'x'.repeat(60)}/y`, 'Feature/UPPER_case.v2'];
  for (const site of ['ultra', 'a', 'abcdefghijkl', 'gadget-demo']) {
    for (const branch of branches) {
      const label = branchLabel(branch);
      for (const host of [null, branch.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40)]) {
        for (const org of [null, 'default', 'abcdefghijkl']) {
          const name = `${siteBranchHostLabel(site, label, host, org)}.${DOMAIN}`;
          assert.ok(classifyBranchDomainHost(name, [DOMAIN]), `the origin routes ${name}`);
          assert.match(name, re, name);
        }
      }
    }
  }
  for (const host of ['demo.example.com', 'preview.example.com', 'admin.example.com', 'drupal.example.com', 'example.com', 'a.berry-demo--ultra.example.com', 'berry-demo--ultra.example.com.evil.test', 'berry-demo--ultra.preview.example.com', '-x--ultra.example.com', 'x--ultra-.example.com', 'berry-demo--ultra.exampleXcom']) {
    assert.doesNotMatch(host, re, host);
  }
});
