// The engine's `foliwake` is one command with @foliwake/cli as its oclif plugin: a command the open CLI has
// lives only there (one class, no drift), and the engine keeps only what needs it (servers, blocks, accounts,
// legacy preview/publish). `docker …` is the package's. Both command sets as oclif finds them, by id.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const PACKAGE = path.dirname(createRequire(import.meta.url).resolve('@foliwake/cli/package.json'));

/** Command ids of an oclif commands folder: `site/status.js` → `site:status`, `servers/index.js` → `servers`. */
async function commandIds(dir) {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.js'))
    .map((entry) => path.relative(dir, path.join(entry.parentPath, entry.name)).replace(/\.js$/, ''))
    .map((file) => file.split(path.sep).filter((part) => part !== 'index').join(':'));
}

test('the engine names @foliwake/cli as its oclif plugin and pins it exactly', async () => {
  const own = JSON.parse(await readFile(path.join(ROOT, 'package.json'), 'utf8'));
  assert.deepEqual(own.oclif.plugins, ['@foliwake/cli']);
  assert.match(own.dependencies['@foliwake/cli'], /^\d+\.\d+\.\d+$/);
});

test('no command id is both the engine’s and @foliwake/cli’s', async () => {
  const engine = await commandIds(path.join(ROOT, 'dist/cli/commands'));
  const shared = new Set(await commandIds(path.join(PACKAGE, 'dist/commands')));
  assert.ok(engine.includes('serve') && shared.has('site:status'), 'both sets are read');
  assert.ok(shared.has('docker:install'), '`docker …` comes from @foliwake/cli');
  assert.deepEqual(engine.filter((id) => shared.has(id)), []);
});
