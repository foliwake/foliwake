#!/usr/bin/env node
// Records what an engine build makes of test/media/fixture-images.js (descriptions: oriented
// size and every variant URL = SHA-256 of its bytes) into main-variants.json. The stored file was
// made with the encoder before the variant cache (origin/main caed75b, the PR's base):
//
//   node test/fixtures/media/record-main-variants.mjs <built engine checkout>
//
// It is valid only for the platform and library versions it names; the test skips otherwise.
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import sharp from 'sharp';

import { fixtureImages } from '../../media/fixture-images.js';

const engine = path.resolve(process.argv[2] ?? '');
if (!process.argv[2]) throw new Error('usage: record-main-variants.mjs <built engine checkout>');
const { createPublishMediaProvider } = await import(path.join(engine, 'dist/media/index.js'));
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const versions = Object.entries(sharp.versions)
  .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  .map(([name, version]) => `${name}-${version}`)
  .join('+');

const dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-main-variants-'));
try {
  const images = await fixtureImages();
  const sources = {};
  for (const [name, bytes] of images) {
    await writeFile(path.join(dir, name), bytes);
    sources[name] = sha(bytes);
  }
  const media = createPublishMediaProvider({ contentRoot: dir });
  const described = {};
  for (const name of images.keys()) described[name] = await media.describe(name);
  const out = path.join(path.dirname(fileURLToPath(import.meta.url)), 'main-variants.json');
  await writeFile(out, `${JSON.stringify({ platform: `${process.platform}-${process.arch}`, versions, sources, described }, null, 1)}\n`);
} finally {
  await rm(dir, { recursive: true, force: true });
}
