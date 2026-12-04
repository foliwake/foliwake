// What keeps the core boundary and the code's shape: core does not reach its clients, files and
// functions stay small, and the old large ones only shrink. Guarded: every .ts/.tsx file under src/,
// admin-ui/src and packages/*/src (generated and vendored code aside, see code-shape.js).
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';

import ts from 'typescript';

import { ROOT, measure } from './code-shape.js';

const SRC = path.join(ROOT, 'src');

// Ceilings for a file and for a function (lines). Screens (.tsx in admin-ui) are smaller; a React
// component (a capitalised function in a .tsx file) may be longer than a plain function.
const MAX_LINES = 400;
const MAX_SCREEN_LINES = 300;
const MAX_DATA_LINES = 600;
const MAX_FUNCTION_LINES = 80;
const MAX_COMPONENT_LINES = 150;

// Data files: one frozen table or SQL schema, no function over 20 lines. They may reach MAX_DATA_LINES.
const DATA_FILES = [];

// Existing files above their ceiling, with their exact size. These numbers only go down: a change
// that shortens one of them lowers its number here, so it cannot grow back. Never raise one.
const LARGE_FILES = {
  'admin-ui/src/App.tsx': 455,
  'admin-ui/src/screens/Addresses.tsx': 409,
  'admin-ui/src/screens/NewCode.tsx': 512,
  'admin-ui/src/screens/addresses-managed.tsx': 317,
  'admin-ui/src/screens/pages/PageDrawer.tsx': 381,
  'admin-ui/src/screens/path/PathStrip.tsx': 332,
  'admin-ui/src/screens/setup/stages.tsx': 439,
  'admin-ui/src/screens/shared.tsx': 354,
  'packages/release-formats/src/branches.ts': 407,
  'packages/release-formats/src/catalog-nav.ts': 463,
  'packages/release-formats/src/query.ts': 476,
  'packages/versioned-repository/src/foliwake-records/records.ts': 454,
  'packages/versioned-repository/src/store/filesystem.ts': 414,
  'packages/versioned-repository/src/store/s3.ts': 534,
  'src/admin/operations.ts': 483,
  'src/admin/release.ts': 470,
  'src/admin/server.ts': 451,
  'src/admin/sources.ts': 454,
  'src/admin/writes.ts': 444,
  'src/content/blocks.ts': 463,
  'src/content/references.ts': 426,
  'src/content/render.ts': 550,
  'src/content/site-blocks.ts': 477,
  'src/history/chain.ts': 408,
  'src/integration/server.ts': 549,
  'src/media/index.ts': 405,
  'src/publish/code.ts': 241,
  'src/server/server.ts': 389,
  'src/sources/acquisition/acquire.ts': 536,
  'src/sources/acquisition/cache.ts': 383,
  'src/sources/acquisition/ledger.ts': 374,
  'src/sources/acquisition/tar.ts': 442,
  'src/sources/approved-fetch.ts': 494,
  'src/sources/config.ts': 415,
  'src/sources/conformance.ts': 266,
  'src/sources/coordinator.ts': 452,
  'src/sources/identity.ts': 346,
  'src/sources/provenance.ts': 402,
  'src/sources/registry.ts': 307,
  'src/sources/snapshots.ts': 249,
};

// Files whose longest function is above MAX_FUNCTION_LINES: that function's exact length. Only down.
const LONGEST_FUNCTIONS = {
  'admin-ui/src/forms/schema.ts': 85,
  'admin-ui/src/screens/path/use-pending.ts': 114,
  'admin-ui/src/screens/path/use-site-path.ts': 107,
  'admin-ui/src/screens/useSiteForm.ts': 106,
  'packages/origin/src/read-broker.ts': 154,
  'packages/versioned-repository/src/store/capabilities.ts': 107,
  'packages/versioned-repository/src/store/filesystem.ts': 157,
  'packages/versioned-repository/src/store/s3.ts': 327,
  'src/accounts/people.ts': 145,
  'src/admin/account-session.ts': 110,
  'src/admin/release.ts': 166,
  'src/admin/server.ts': 326,
  'src/auth/builtin.ts': 104,
  'src/branches/db.ts': 103,
  'src/branches/deletion.ts': 103,
  'src/branches/index.ts': 107,
  'src/cli/core-runtime.ts': 120,
  'src/content/blocks.ts': 96,
  'src/content/frontmatter.ts': 222,
  'src/content/page.ts': 108,
  'src/content/site.ts': 80,
  'src/core/operations/executor.ts': 138,
  'src/core/operations/table.ts': 158,
  'src/create/index.ts': 106,
  'src/history/admin.ts': 231,
  'src/integration/engine.ts': 113,
  'src/integration/server.ts': 398,
  'src/observability/span-layer.ts': 124,
  'src/publish/code-artifact.ts': 84,
  'src/publish/pending-preview.ts': 114,
  'src/publish/snapshot.ts': 123,
  'src/server/code-watcher.ts': 125,
  'src/server/dev-reload.ts': 114,
  'src/server/one-port/server.ts': 83,
  'src/server/server.ts': 203,
  'src/shared/state-lock.ts': 89,
  'src/sites/addresses.ts': 89,
  'src/sites/context.ts': 114,
  'src/source/index.ts': 330,
  'src/sources/acquisition/client.ts': 85,
  'src/sources/acquisition/inflate.ts': 103,
  'src/sources/acquisition/request.ts': 101,
  'src/sources/acquisition/tar.ts': 120,
  'src/sources/acquisition/test-repository.ts': 84,
  'src/sources/approved-fetch.ts': 137,
  'src/sources/config.ts': 96,
  'src/sources/conformance.ts': 130,
  'src/sources/coordinator.ts': 172,
  'src/sources/identity.ts': 73,
  'src/sources/item-cache.ts': 117,
  'src/sources/local-markdown/index.ts': 185,
  'src/sources/provenance.ts': 90,
  'src/sources/registry.ts': 109,
  'src/sources/schema.ts': 93,
  'src/sources/snapshots.ts': 78,
};

// Files whose longest React component is above MAX_COMPONENT_LINES: its exact length. Only down.
const LONGEST_COMPONENTS = {
  'admin-ui/src/App.tsx': 374,
  'admin-ui/src/people/MembersScreen.tsx': 203,
  'admin-ui/src/screens/Addresses.tsx': 292,
  'admin-ui/src/screens/Cdn.tsx': 155,
  'admin-ui/src/screens/Media.tsx': 168,
  'admin-ui/src/screens/SiteDiagram.tsx': 173,
  'admin-ui/src/screens/Storage.tsx': 194,
  'admin-ui/src/screens/pages/PageDrawer.tsx': 256,
  'admin-ui/src/screens/pages/PageTree.tsx': 180,
  'admin-ui/src/screens/pages/PagesScreen.tsx': 162,
  'admin-ui/src/screens/path/PathStrip.tsx': 269,
  'admin-ui/src/screens/setup/PreviewStage.tsx': 185,
};

const shapes = await measure();

function ceilingOf(file) {
  if (DATA_FILES.includes(file)) return MAX_DATA_LINES;
  return file.startsWith('admin-ui/src/') && file.endsWith('.tsx') ? MAX_SCREEN_LINES : MAX_LINES;
}

// A recorded number must equal the measured one: above it the code grew, below it the record is stale.
function checkRecords(records, what, measured) {
  for (const [file, recorded] of Object.entries(records)) {
    assert.ok(shapes.has(file), `${file} is recorded but no longer exists: remove its record`);
    const actual = measured(shapes.get(file));
    assert.ok(actual <= recorded, `${file}: ${what} grew to ${actual} lines (recorded ${recorded}); move code out`);
    assert.ok(actual >= recorded, `${file}: ${what} shrank to ${actual} lines: lower its record to ${actual}`);
  }
}

function checkCeiling(records, what, ceiling, measured) {
  const over = [];
  for (const [file, shape] of shapes) {
    if (records[file] !== undefined) continue;
    const limit = typeof ceiling === 'function' ? ceiling(file) : ceiling;
    if (measured(shape) > limit) over.push(`${file}: ${what} ${measured(shape)} lines (at most ${limit})`);
  }
  assert.deepEqual(over, []);
}

async function sourcesIn(dir) {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.ts'))
    .map((entry) => path.join(entry.parentPath, entry.name));
}

test('src/core reaches neither src/cli nor src/admin, not even through what it imports', async () => {
  const seen = new Set();
  const pending = await sourcesIn(path.join(SRC, 'core'));
  while (pending.length) {
    const file = pending.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    for (const { fileName } of ts.preProcessFile(await readFile(file, 'utf8'), true, true).importedFiles) {
      if (fileName.startsWith('.')) pending.push(path.resolve(path.dirname(file), fileName).replace(/\.js$/, '.ts'));
    }
  }
  assert.ok(seen.has(path.join(SRC, 'publish', 'index.ts')), 'the walk follows imports out of src/core');
  const isClient = (file) => ['cli', 'admin'].some((dir) => file.startsWith(path.join(SRC, dir) + path.sep));
  assert.deepEqual(
    [...seen].filter(isClient).map((file) => path.relative(SRC, file)),
    [],
  );
});

test('the guard sees src/, admin-ui/src and packages/*/src', () => {
  for (const root of ['src/', 'admin-ui/src/', 'packages/']) {
    assert.ok(
      [...shapes.keys()].some((file) => file.startsWith(root)),
      root,
    );
  }
});

test(`files stay at ${MAX_LINES} lines or fewer (screens ${MAX_SCREEN_LINES}, data files ${MAX_DATA_LINES})`, () => {
  checkCeiling(LARGE_FILES, 'file', ceilingOf, (shape) => shape.lines);
});

test(`functions stay at ${MAX_FUNCTION_LINES} lines or fewer, components at ${MAX_COMPONENT_LINES}`, () => {
  checkCeiling(LONGEST_FUNCTIONS, 'longest function', MAX_FUNCTION_LINES, (shape) => shape.function);
  checkCeiling(LONGEST_COMPONENTS, 'longest component', MAX_COMPONENT_LINES, (shape) => shape.component);
});

test('data files keep no function over 20 lines', () => {
  for (const file of DATA_FILES) assert.ok(shapes.get(file).function <= 20, file);
});

test('the large old files match their recorded size', () => {
  checkRecords(LARGE_FILES, 'the file', (shape) => shape.lines);
});

test('the long old functions and components match their recorded length', () => {
  checkRecords(LONGEST_FUNCTIONS, 'the longest function', (shape) => shape.function);
  checkRecords(LONGEST_COMPONENTS, 'the longest component', (shape) => shape.component);
});
