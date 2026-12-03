// site-kit/ holds the published `@foliwake/block-kit` (the pinned devDependency), byte for byte:
// `pnpm blocks:kit` (tools/block-kit-sync.mjs) copies it. The readable block-kit.debug.js never goes into it,
// so never into a code release.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { KIT_FILES, KIT_PACKAGE, SITE_KIT_DIR, kitPackageDir } from '../../tools/block-kit-sync.mjs';

const ENGINE = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));

function sha256(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

test('the devDependency is pinned to an exact version, and that version is installed', () => {
  const pinned = ENGINE.devDependencies[KIT_PACKAGE];
  assert.match(pinned, /^\d+\.\d+\.\d+$/);
  const installed = JSON.parse(readFileSync(path.join(kitPackageDir(), 'package.json'), 'utf8'));
  assert.equal(installed.version, pinned);
});

test('every site-kit file of the kit equals the package file (run `pnpm blocks:kit` after a bump)', () => {
  const from = kitPackageDir();
  for (const [target, source] of Object.entries(KIT_FILES)) {
    assert.equal(sha256(path.join(SITE_KIT_DIR, target)), sha256(path.join(from, source)), `site-kit/${target}`);
  }
});

test('the readable kit is not in site-kit/, and the kit loads lit-html.js lazily, next to it', () => {
  assert.equal(existsSync(path.join(SITE_KIT_DIR, 'block-kit.debug.js')), false);
  const kit = readFileSync(path.join(SITE_KIT_DIR, 'block-kit.js'), 'utf8');
  assert.match(kit, /import\("\.\/lit-html\.js"\)/);
  assert.doesNotMatch(kit, /^import\b|[;}]import\s*[{*"']/m, 'no static import');
});
