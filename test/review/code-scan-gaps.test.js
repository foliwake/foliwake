// Regressions of the template-literal / new URL() checks.
// (a) False positive: `new URL('.', import.meta.url)` and
//     `new URL('..', import.meta.url)` (the module's directory / parent, a
//     common idiom) are refused as "resolves to <dir>, which is not in the
//     release": checkMetaUrl treats a directory reference without a trailing
//     slash as a file.
// (b) Gap: an interpolated template import whose static prefix leaves the
//     release (`../../../${x}`) is accepted, although checkMetaUrl already
//     resolves interpolated prefixes for new URL(). (code-reference-scan.test.js documents
//     this as a limit with `assert.ok(true)`.)
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';

import { buildCodeRelease } from '../../dist/publish/code.js';
import { REPO } from './helpers.js';
import { HTML_CONTRACT } from '../../dist/publish/records.js';

async function withExtra(source) {
  const inputs = new Map();
  async function walk(relative) {
    for (const entry of await readdir(path.join(REPO, relative), { withFileTypes: true })) {
      const child = `${relative}/${entry.name}`;
      if (entry.isDirectory()) await walk(child);
      else if (/\.(js|css|json)$/.test(entry.name)) inputs.set(child, await readFile(path.join(REPO, child)));
    }
  }
  for (const root of ['components', 'scripts', 'styles']) await walk(root);
  inputs.set('components/accordion/extra.js', Buffer.from(`${source}\n`));
  const accordion = inputs.get('components/accordion/accordion.js').toString('utf8');
  inputs.set('components/accordion/accordion.js', Buffer.from(`import './extra.js';\n${accordion}`));
  return buildCodeRelease({ inputs, htmlContract: HTML_CONTRACT });
}

for (const spec of ['.', '..']) {
  test(`new URL(${JSON.stringify(spec)}, import.meta.url) is a valid in-release directory reference`, async () => {
    const built = await withExtra(`export const dir = new URL(${JSON.stringify(spec)}, import.meta.url);`);
    assert.deepEqual(built.problems ?? [], []);
  });
}

test('an interpolated template import whose static prefix escapes the release is refused', async () => {
  const built = await withExtra('export const load = (x) => import(`../../../cd_other/components/${x}.js`);');
  assert.match((built.problems ?? []).join('\n'), /escapes the release directory/);
});
