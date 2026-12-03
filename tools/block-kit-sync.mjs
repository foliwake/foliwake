#!/usr/bin/env node
// `pnpm blocks:kit`: copies the browser block kit from the pinned devDependency `@foliwake/block-kit`
// (node_modules) into site-kit/, the engine's copy that every code release gets under `_foliwake/`
// (src/blocks/site-kit.ts). Updating the kit is one bump: change the devDependency's version, install, run this,
// commit site-kit/. test/blocks/block-kit-sync.test.js fails when site-kit/ differs from the package.
//
// The package's block-kit.debug.js (the readable kit) is not copied: it is never part of a code release.
import { copyFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const KIT_PACKAGE = '@foliwake/block-kit';
export const SITE_KIT_DIR = fileURLToPath(new URL('../site-kit/', import.meta.url));

/** site-kit/ file → the package's file (paths inside the package). */
export const KIT_FILES = Object.freeze({
  'block-kit.js': 'dist/block-kit.js',
  'lit-html.js': 'dist/lit-html.js',
  'lit-html.LICENSE': 'dist/lit-html.LICENSE',
  'block-kit.d.ts': 'dist/foliwake.d.ts',
});

/** The installed package's folder (resolved from the engine root, where the devDependency is). */
export function kitPackageDir() {
  const require = createRequire(new URL('../package.json', import.meta.url));
  return path.dirname(require.resolve(`${KIT_PACKAGE}/package.json`));
}

function syncKit() {
  const from = kitPackageDir();
  for (const [target, source] of Object.entries(KIT_FILES)) {
    copyFileSync(path.join(from, source), path.join(SITE_KIT_DIR, target));
    console.log(`site-kit/${target} ← ${KIT_PACKAGE}/${source}`);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) syncKit();
