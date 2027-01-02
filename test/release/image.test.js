// The image as a folder on its way to the registry, and the names of main's images.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';

import { mainStep, sendStep } from '../../tools/release.mjs';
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

/** Pushes a commit to main: `{ world, commit, position }` of the run that this starts. */
function push() {
  const { commits } = services.main;
  const position = commits.length + 1;
  commits.push(commitOf(position));
  return { world: new Run(services, commitOf(position), '').world(), commit: commitOf(position), position };
}

/** What the build job leaves for this push: `{ digest, folder }`. */
function build({ commit, position }, more = {}, architectures) {
  const image = makeImage({ kind: 'main', commit, position, ...more }, architectures);
  return { digest: image.digest, folder: writeImage(services.folder, image) };
}

const publish = ({ world }, { digest, folder }) => mainStep(world, digest, folder);
const nameOf = (name) => services.names.get(name);

test(':main goes to the image of the newest commit; an old run that is started again leaves it', async () => {
  const old = push();
  const image = build(old);
  await publish(old, image);
  assert.equal(nameOf('main'), image.digest);
  assert.equal(nameOf(`sha-${old.commit.slice(0, 7)}`), image.digest);
  const newer = push();
  await publish(old, build(old));
  assert.equal(nameOf('main'), image.digest, 'main is ahead of that run');
  const next = build(newer);
  await publish(newer, next);
  await publish(old, image);
  assert.equal(nameOf('main'), next.digest);
});

test('an image that the build of this run did not make, or that is another engine, is not sent', async () => {
  const run = push();
  const right = build(run);
  const other = build(run);
  await assert.rejects(
    publish(run, { digest: right.digest, folder: other.folder }),
    new RegExp(`The image folder has ${other.digest}, but the build made ${right.digest}`),
  );
  await assert.rejects(publish(run, build(run, { kind: 'development' })), /has kind "development", not "main"/);
  await assert.rejects(
    publish(run, build(run, { commit: commitOf(9) })),
    new RegExp(`has commit "0+9", not "${run.commit}"`),
  );
  await assert.rejects(publish(run, build(run, { position: 2 })), /has position "2", not "1"/);
  await assert.rejects(publish(run, build(run, {}, ['arm64'])), /is for "linux\/arm64", not for/);
  const release = { number: '9.8.0', commit: run.commit, position: 1 };
  await assert.rejects(sendStep(run.world, { ...right, release }, right.folder), /has kind "main", not "release"/);
  assert.deepEqual(services.writes, []);
});

test('a job that failed after :main was moved can be run again', async () => {
  const run = push();
  const image = build(run);
  await publish(run, image);
  const next = push();
  const newer = build(next);
  // The last write moves :main. The layer that both images have is not sent again: two writes fewer than before.
  services.failAt(services.writes.length - 2, 'after');
  await assert.rejects(publish(next, newer));
  services.failAt(null);
  assert.equal(nameOf('main'), newer.digest, 'the name is moved although the job is red');
  await publish(next, newer);
  assert.equal(nameOf('main'), newer.digest);
});
