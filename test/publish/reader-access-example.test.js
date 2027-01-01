// The site of examples/reader-access: its page compiles into the two versions that the example shows. The example as a
// whole runs in Docker: `node examples/reader-access/demo.mjs check`.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';

import { parseSiteConfig } from '@foliwake/release-formats/site-config';
import { buildSite } from '../../dist/content/index.js';
import { parsePack } from '../../dist/content/pack.js';
import { REPO } from './helpers.js';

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
