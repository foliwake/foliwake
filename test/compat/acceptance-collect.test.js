// One engine's side of the acceptance harness (tools/compat/acceptance/collect.mjs) in Google Chrome: this
// checkout compiles the harness's own fixture site, and the kit's readFields reads every block root of it.
// The fixture has each shape of block HTML that container-blocks §6.1 asks a run to cover. A kit that cannot
// read a root stops the run.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { collect } from '../../tools/compat/acceptance/collect.mjs';
import { SHAPES, openFieldReader } from '../../tools/compat/acceptance/fields.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const FIXTURE = path.join(REPO, 'test/fixtures/acceptance/blocks/foliwake.config.json');

test('the fixture site compiles, and readFields reads its block root', { timeout: 120_000 }, async () => {
  const workDir = await mkdtemp(path.join(os.tmpdir(), 'fw-acceptance-collect-'));
  let sites;
  try {
    ({ sites } = await collect(REPO, [{ name: 'blocks', config: FIXTURE }], workDir));
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
  const site = sites.blocks;
  assert.deepEqual(Object.keys(site.pages), ['mixed.md', 'shapes.md']);
  assert.equal(site.pages['mixed.md'].body, null);
  assert.deepEqual(
    site.pages['mixed.md'].diagnostics.map((d) => d.code),
    ['BLOCKS_CONTENT_UNEXPECTED'],
  );
  const [root] = site.fields['shapes.md'];
  assert.equal(root.component, 'shapes');
  assert.equal(root.fields.title, 'A heading with an anchor');
  assert.deepEqual(root.fields.steps, ['A bullet', 'Another bullet']);
  assert.deepEqual(root.fields.notes, ['Points', 'A second note.']);
  assert.deepEqual(
    root.fields.options.map((option) => [option.id, option.correct, option.why]),
    [
      ['a1', false, 'Not this way.'],
      ['a2', true, undefined],
    ],
  );
  for (const [shape, count] of Object.entries(site.seen)) assert.ok(count > 0, `${shape} is seen`);
  assert.deepEqual(Object.keys(site.seen), SHAPES);
});

test(
  'a block root the kit cannot read fails the collection, naming the page, root and block',
  { timeout: 60_000 },
  async () => {
    const kit = 'export function readFields() { throw new Error("broken kit"); }';
    const workDir = await mkdtemp(path.join(os.tmpdir(), 'fw-acceptance-fields-'));
    const reader = await openFieldReader(kit, workDir);
    try {
      const html = '<div data-component="card"></div><div data-component="hero"></div>';
      await assert.rejects(
        reader.read([['a.md', html]]),
        /readFields failed on a\.md, block root 0 \(card\): broken kit/,
      );
    } finally {
      await reader.close();
      await rm(workDir, { recursive: true, force: true });
    }
  },
);
