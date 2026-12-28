// What the dashboard loads first. The storage graph brings a drawing library (@xyflow/react): it is in the chunk of
// its own screen, loaded when that screen opens, and never in the entry chunk. So is three.js, which draws a model of
// Media when somebody asks to look at it.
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

const model = manifest['src/screens/media/viewers/model/show-model.ts'];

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

/** A message of three.js, which the renderer cannot do without. */
const LIBRARY_3D = 'THREE.WebGLRenderer';

test('what draws models is its own chunk, of a size to be loaded on a click', async () => {
  assert.equal(model?.isDynamicEntry, true);
  for (const chunk of withImports(entry)) assert.ok(!(await sourceOf(chunk)).includes(LIBRARY_3D), chunk.file);
  const source = await sourceOf(model);
  assert.ok(source.includes(LIBRARY_3D));
  assert.ok(!source.includes('WebAssembly'), 'the policy of the page would not let it run');
  const size = gzipSync(source).byteLength;
  assert.ok(size < 200_000, `${size} bytes with gzip`);
});

test('the licences of the bundled libraries are beside the bundle', async () => {
  const licences = await readFile(path.join(DIR, '.vite/license.md'), 'utf8');
  for (const name of ['three', 'react', '@xyflow/react']) assert.match(licences, new RegExp(`^## ${name} - `, 'm'));
});
