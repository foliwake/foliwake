// The site of examples/reader-access: its page compiles into the two versions that the example shows. The example as a
// whole runs in Docker: `node examples/reader-access/demo.mjs check`. Its image is always built from the checkout.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { parseSiteConfig } from '@foliwake/release-formats/site-config';
import { buildSite } from '../../dist/content/index.js';
import { parsePack } from '../../dist/content/pack.js';
import { buildImage } from '../../examples/reader-access/container.mjs';
import { REPO, git } from './helpers.js';

const SITE = path.join(REPO, 'examples/reader-access/site');

async function blocksOf(folder) {
  const names = await readdir(folder);
  const definitionOf = async (name) => JSON.parse(await readFile(path.join(folder, name, `${name}.json`), 'utf8'));
  const blocks = Object.fromEntries(await Promise.all(names.map(async (name) => [name, await definitionOf(name)])));
  return parsePack(JSON.stringify({ schema: 'foliwake-blocks/1', blocks }));
}

test('the quiz page of the example has three closed blocks, and nothing of them for a guest', async () => {
  const { config, problems } = parseSiteConfig(await readFile(path.join(SITE, 'site.yaml')));
  assert.deepEqual(problems ?? [], []);
  const { pack, issues } = await blocksOf(path.join(SITE, 'components'));
  assert.deepEqual(issues, []);
  const { pages } = await buildSite({
    cwd: SITE,
    siteBlocks: { pack },
    readers: config.readers,
    authoringDefault: config.authoring,
  });
  assert.deepEqual(
    pages.flatMap(({ diagnostics }) => diagnostics),
    [],
  );
  const { body, full } = pages.find(({ id }) => id === 'camera-quiz');
  const closed = (html) => html.match(/<details data-component="explanation"/g)?.length ?? 0;
  assert.deepEqual([closed(body), closed(full.body)], [0, 3]);
  assert.equal(full.right, 'club.read');
  assert.match(body, /Members of the club also see/);
  assert.doesNotMatch(full.body, /Members of the club also see/);
  assert.doesNotMatch(body, /Opening the aperture|front reeds|instructor's comment/);
});

test('the image of the example is built each time, and names the commit it is from', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'reader-access-docker-'));
  const { PATH } = process.env;
  t.after(async () => {
    process.env.PATH = PATH;
    await rm(dir, { recursive: true, force: true });
  });
  // In place of Docker: it has every image that it is asked for, and writes down each call.
  const calls = path.join(dir, 'calls');
  await writeFile(path.join(dir, 'docker'), `#!/bin/sh\necho "$*" >> '${calls}'\n`);
  await chmod(path.join(dir, 'docker'), 0o755);
  process.env.PATH = `${dir}${path.delimiter}${PATH}`;
  buildImage('an-image');
  buildImage('an-image');
  const made = (await readFile(calls, 'utf8')).trim().split('\n');
  const builds = made.filter((call) => call.startsWith('build '));
  assert.equal(builds.length, 2, 'an image that is there is not taken as it is');
  const revision = `--label org.opencontainers.image.revision=${git(REPO, 'rev-parse', 'HEAD')}`;
  for (const build of builds) {
    assert.ok(build.includes(revision), build);
    assert.ok(build.endsWith(`-t an-image ${REPO}`), build);
  }
});
