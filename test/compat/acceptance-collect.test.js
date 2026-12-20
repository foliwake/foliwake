// One engine's side of the acceptance harness (tools/compat/acceptance/collect.mjs) in Google Chrome: this
// checkout compiles the harness's own fixture site, and the kit's readFields reads every block root of it.
// The fixture has each shape of block HTML that container-blocks §6.1 asks a run to cover. A kit that cannot
// read a root stops the run. The browser is the parent's: a collector stopped while it connects leaves none.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { collect } from '../../tools/compat/acceptance/collect.mjs';
import { collectBoth } from '../../tools/compat/acceptance/collectors.mjs';
import { SHAPES, openFieldReader, withBrowserServer } from '../../tools/compat/acceptance/fields.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const FIXTURE = path.join(REPO, 'test/fixtures/acceptance/blocks/foliwake.config.json');

test('the fixture site compiles, and readFields reads its block root', { timeout: 120_000 }, async () => {
  const workDir = await mkdtemp(path.join(os.tmpdir(), 'fw-acceptance-collect-'));
  let sites;
  try {
    const spec = [{ name: 'blocks', config: FIXTURE }];
    ({ sites } = await withBrowserServer(({ wsEndpoint }) => collect(REPO, spec, workDir, wsEndpoint)));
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

test('a block root the kit cannot read fails the collection, naming page, root and block', { timeout: 60_000 }, () =>
  withBrowserServer(async ({ wsEndpoint }) => {
    const kit = 'export function readFields() { throw new Error("broken kit"); }';
    const reader = await openFieldReader(kit, wsEndpoint);
    try {
      const html = '<div data-component="card"></div><div data-component="hero"></div>';
      const reading = reader.read([['a.md', html]]);
      await assert.rejects(reading, /readFields failed on a\.md, block root 0 \(card\): broken kit/);
    } finally {
      await reader.close();
    }
  }),
);

/**
 * A collector stand-in that connects to the browser it is given and never finishes (engine root "connect"), or
 * fails once the other has started connecting (engine root "fail").
 */
function fakeCollector(playwright) {
  return `
import { existsSync, writeFileSync } from 'node:fs';
import { chromium } from ${JSON.stringify(playwright)};
const [root, , workDir, wsEndpoint] = process.argv.slice(2);
if (root === 'fail') {
  const wait = setInterval(() => {
    if (!existsSync(workDir + '/../after/connecting')) return;
    console.error('broken engine');
    process.exit(1);
  }, 20);
} else {
  process.on('SIGTERM', () => {});
  writeFileSync(workDir + '/connecting', '');
  await chromium.connect(wsEndpoint);
  setInterval(() => {}, 1000);
}
`;
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test(
  'collectors stopped while they start leave no browser: the parent closes its own',
  { timeout: 60_000 },
  async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'fw-acceptance-startup-'));
    try {
      await writeFile(path.join(dir, 'fake.mjs'), fakeCollector(import.meta.resolve('playwright-core')));
      await mkdir(path.join(dir, 'run'));
      const options = { script: path.join(dir, 'fake.mjs'), runDir: path.join(dir, 'run'), sitesFile: 'sites.json' };
      const engines = { before: 'fail', after: 'connect' };
      let browserPid = null;
      const run = withBrowserServer(({ wsEndpoint, pid }) => {
        browserPid = pid;
        return collectBoth({ ...options, wsEndpoint, engines, timeoutMs: 60_000, graceMs: 300 });
      });
      await assert.rejects(run, /the before engine \(fail\) failed/);
      assert.ok(Number.isInteger(browserPid));
      assert.equal(alive(browserPid), false, 'the browser is closed');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
);
