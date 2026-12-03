// site.yaml `blocks`: a site whose components/components.json the engine generates (block folders only) names the
// module an embedding app loads; it goes into the generated descriptor, so code prepare checks it and delivery
// sends X-Foliwake-Blocks. A hand-written descriptor keeps its own key.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { parseSiteConfig } from '@foliwake/release-formats/site-config';

import { buildCodeRelease } from '../../dist/publish/code.js';
import { HTML_CONTRACT } from '../../dist/publish/records.js';

const BLOCKS = { entry: 'scripts/blocks.js', contract: 2, eventPrefix: 'demo' };
const SITE_YAML = 'version: 1\nblocks:\n  entry: scripts/blocks.js\n  contract: 2\n  eventPrefix: demo\n';

const parse = (text) => parseSiteConfig(new TextEncoder().encode(text));

/** Release inputs of a site with one block folder and no hand-written descriptor. */
function inputs(extra = {}) {
  const files = {
    'scripts/components.js': '// loader\n',
    'styles/styles.css': '/* site */\n',
    'components/note/note.css': '.note{}\n',
    ...extra,
  };
  return new Map(Object.entries(files).map(([file, text]) => [file, Buffer.from(text)]));
}

const build = (extra) => buildCodeRelease({ inputs: inputs(extra), htmlContract: HTML_CONTRACT });

describe('site.yaml blocks', () => {
  test('parsed with the shared rule', () => {
    assert.deepEqual(parse(SITE_YAML).config.blocks, BLOCKS);
    assert.equal(parse('version: 1\n').config.blocks, null);
  });

  test('bad shapes are reported with the rule', () => {
    const bad = [
      'version: 1\nblocks: scripts/blocks.js\n',
      'version: 1\nblocks:\n  entry: lib/blocks.js\n  contract: 2\n  eventPrefix: demo\n',
      'version: 1\nblocks:\n  entry: scripts/blocks.js\n  contract: "2"\n  eventPrefix: demo\n',
      'version: 1\nblocks:\n  entry: scripts/blocks.js\n  contract: 2\n  eventPrefix: demo\n  extra: 1\n',
    ];
    for (const text of bad) assert.ok(parse(text).problems?.length, text);
  });
});

describe('code release with a generated descriptor', () => {
  test('site.yaml blocks goes into the generated components.json', async () => {
    const release = await build({ 'site.yaml': SITE_YAML, 'scripts/blocks.js': 'export {};\n' });
    assert.equal(release.problems, undefined);
    const stored = JSON.parse(release.files.get('components/components.json').toString('utf8'));
    assert.deepEqual(stored.blocks, BLOCKS);
    assert.deepEqual(stored.components.note, { css: true, js: false });
  });

  test('a missing entry file refuses the release', async () => {
    const release = await build({ 'site.yaml': SITE_YAML });
    assert.match(release.problems.join('\n'), /CODE_ASSET_MISSING scripts\/blocks\.js/);
  });

  test('without the key the generated descriptor has no blocks', async () => {
    const release = await build({ 'site.yaml': 'version: 1\n' });
    assert.equal(release.problems, undefined);
    assert.equal(JSON.parse(release.files.get('components/components.json').toString('utf8')).blocks, undefined);
  });

  test('with a hand-written descriptor, site.yaml blocks is refused (one place)', async () => {
    const descriptor = JSON.stringify({ htmlContract: HTML_CONTRACT, components: { note: { css: true, js: false } } });
    const release = await build({
      'site.yaml': SITE_YAML,
      'scripts/blocks.js': 'export {};\n',
      'components/components.json': descriptor,
    });
    assert.match(release.problems.join('\n'), /SITE_CONFIG_INVALID site\.yaml: site\.yaml names `blocks`/);
  });
});
