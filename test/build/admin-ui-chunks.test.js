// What the dashboard loads first. The storage graph brings a drawing library (@xyflow/react): it is in the chunk of
// its own screen, loaded when that screen opens, and never in the entry chunk.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

const DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../dist/admin-ui');
const manifest = JSON.parse(await readFile(path.join(DIR, '.vite/manifest.json'), 'utf8'));
const entry = Object.values(manifest).find((chunk) => chunk.isEntry);
const graph = manifest['src/screens/graph/StorageGraphScreen.tsx'];

/** A class name the library puts on every canvas: it is in whatever chunk holds the library. */
const LIBRARY = 'react-flow__';

/** The chunks a chunk loads with itself. */
function withImports(chunk) {
  return [chunk, ...(chunk.imports ?? []).flatMap((name) => withImports(manifest[name]))];
}

const sourceOf = (chunk) => readFile(path.join(DIR, chunk.file), 'utf8');

test('the storage graph is its own chunk, and the first load does not have its library', async () => {
  assert.equal(graph?.isDynamicEntry, true);
  assert.ok(entry.dynamicImports.includes('src/screens/graph/StorageGraphScreen.tsx'));
  for (const chunk of withImports(entry)) assert.ok(!(await sourceOf(chunk)).includes(LIBRARY), chunk.file);
  assert.ok((await sourceOf(graph)).includes(LIBRARY));
});

test('the storage graph chunk stays small enough to open quickly', async () => {
  const size = gzipSync(await sourceOf(graph)).byteLength;
  assert.ok(size < 100_000, `${size} bytes with gzip`);
});
