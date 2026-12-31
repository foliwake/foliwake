// The image as a folder on its way to the registry, and the names of main's images.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';

import { mainStep } from '../../tools/release.mjs';
import { readImageFolder } from '../../tools/release/image-folder.mjs';
import { makeImage, writeImage } from './image.js';
import { Run, Services, commitOf } from './world.js';

let services;

beforeEach(async () => {
  services = new Services();
  await services.start();
});
afterEach(() => services.stop());

test('an image folder with a changed or missing file, or with two images, is refused', () => {
  const image = makeImage({ kind: 'main' });
  const [layer] = image.blobs.keys();
  const fileIn = (folder) => path.join(folder, 'blobs', ...layer.split(':'));
  const changed = writeImage(services.folder, image);
  writeFileSync(fileIn(changed), 'other bytes');
  assert.throws(() => readImageFolder(changed), /has other bytes under sha256:/);
  const missing = writeImage(services.folder, image);
  rmSync(fileIn(missing));
  assert.throws(() => readImageFolder(missing), /ENOENT/);
  const two = writeImage(services.folder, image);
  writeFileSync(path.join(two, 'index.json'), JSON.stringify({ manifests: [{}, {}] }));
  assert.throws(() => readImageFolder(two), /has 2 images, not one/);
});

test(':main goes to the image of the newest commit; an old run that is started again leaves it', async () => {
  const folder = () => writeImage(services.folder, makeImage({ kind: 'main' }));
  const digestOf = (each) => readImageFolder(each).digest;
  const push = () => {
    const { commits } = services.main;
    commits.push(commitOf(commits.length + 1));
    return new Run(services, commits.at(-1), '').world();
  };
  const [old, image, next] = [push(), folder(), folder()];
  await mainStep(old, image);
  assert.equal(services.names.get('main'), digestOf(image));
  assert.equal(services.names.get(`sha-${commitOf(1).slice(0, 7)}`), digestOf(image));
  const newer = push();
  await mainStep(old, folder());
  assert.equal(services.names.get('main'), digestOf(image), 'main is ahead of that run');
  await mainStep(newer, next);
  await mainStep(old, image);
  assert.equal(services.names.get('main'), digestOf(next));
});
