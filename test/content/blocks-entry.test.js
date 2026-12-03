// The optional `blocks` key of components/components.json (content-components.md §8.1, 2026-11-19):
// the shared rule, the descriptor checks and the code release step.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { blocksHeaderValue, isBlocksEntryPath, parseBlocksEntry } from '@foliwake/release-formats/blocks-entry';
import { validateDescriptor } from '@foliwake/release-formats/descriptor';

import { buildCodeRelease } from '../../dist/publish/code.js';
import { HTML_CONTRACT } from '../../dist/publish/records.js';

const BLOCKS = { entry: 'scripts/blocks.js', contract: 2, eventPrefix: 'demo' };
const COMPONENTS = {
  hero: { css: false, js: false },
  accordion: { css: false, js: false },
  lesson: { css: false, js: false },
};

function descriptorText(extra = {}) {
  return JSON.stringify({ htmlContract: HTML_CONTRACT, components: COMPONENTS, ...extra });
}

async function diagnosticsOf(extra, files = ['scripts/blocks.js']) {
  return validateDescriptor({
    readText: async () => descriptorText(extra),
    hasFile: async (file) => files.includes(file),
    htmlContract: HTML_CONTRACT,
    schemaNames: Object.keys(COMPONENTS),
  });
}

function inputs(descriptor, extraFiles = {}) {
  const files = {
    'scripts/components.js': '// loader\n',
    'styles/styles.css': '/* site */\n',
    'components/components.json': descriptor,
    ...extraFiles,
  };
  return new Map(Object.entries(files).map(([file, text]) => [file, Buffer.from(text)]));
}

describe('blocks entry rule', () => {
  test('entry paths follow the SDK rule', () => {
    for (const ok of ['scripts/blocks.js', 'components/kit/index.js', '_foliwake/blocks.v2.js']) {
      assert.equal(isBlocksEntryPath(ok), true, ok);
    }
    const bad = ['blocks.js', 'styles/blocks.js', 'scripts/blocks.mjs', 'scripts/../x.js', 'scripts/a..b.js'];
    bad.push('scripts//x.js', '/scripts/x.js', 'scripts/.x.js', `scripts/${'a/'.repeat(7)}x.js`, 42);
    for (const value of bad) assert.equal(isBlocksEntryPath(value), false, String(value));
  });

  test('parse keeps only a complete, valid object', () => {
    assert.deepEqual(parseBlocksEntry(BLOCKS), BLOCKS);
    assert.equal(parseBlocksEntry({ ...BLOCKS, extra: 1 }), null);
    assert.equal(parseBlocksEntry({ ...BLOCKS, contract: '2' }), null);
    assert.equal(parseBlocksEntry({ ...BLOCKS, contract: 0 }), null);
    assert.equal(parseBlocksEntry({ ...BLOCKS, contract: 2.5 }), null);
    assert.equal(parseBlocksEntry({ ...BLOCKS, eventPrefix: 'Demo' }), null);
    assert.equal(parseBlocksEntry({ entry: 'scripts/blocks.js', contract: 2 }), null);
    assert.equal(parseBlocksEntry(null), null);
    assert.equal(parseBlocksEntry([BLOCKS]), null);
  });

  test('header value is an RFC 8941 dictionary, null without a valid key', () => {
    assert.equal(blocksHeaderValue({ blocks: BLOCKS }), 'entry="scripts/blocks.js", contract=2, prefix="demo"');
    assert.equal(blocksHeaderValue({ components: {} }), null);
    assert.equal(blocksHeaderValue({ blocks: { ...BLOCKS, entry: 'scripts/"x".js' } }), null);
    assert.equal(blocksHeaderValue(null), null);
  });
});

describe('descriptor checks with blocks', () => {
  test('a valid key whose entry exists gives no diagnostics', async () => {
    assert.deepEqual(await diagnosticsOf({ blocks: BLOCKS }), []);
  });

  test('a descriptor without the key is unchanged', async () => {
    assert.deepEqual(await diagnosticsOf({}), []);
  });

  test('a missing entry file is CODE_ASSET_MISSING on that file', async () => {
    const [problem, ...rest] = await diagnosticsOf({ blocks: BLOCKS }, []);
    assert.equal(rest.length, 0);
    assert.equal(problem.code, 'CODE_ASSET_MISSING');
    assert.equal(problem.file, 'scripts/blocks.js');
    assert.equal(problem.severity, 'error');
  });

  test('an invalid key is CODE_DESCRIPTOR_INVALID naming the rule', async () => {
    const [problem] = await diagnosticsOf({ blocks: { ...BLOCKS, entry: 'styles/x.js' } });
    assert.equal(problem.code, 'CODE_DESCRIPTOR_INVALID');
    assert.match(problem.message, /"blocks" must be/);
  });

  test('other unknown top-level keys are still refused', async () => {
    const [problem] = await diagnosticsOf({ block: BLOCKS });
    assert.match(problem.message, /Unknown top-level key "block"/);
    assert.match(problem.fix, /htmlContract, components, blocks/);
  });
});

describe('code release step with blocks', () => {
  test('a release with the entry keeps the key in its descriptor', async () => {
    const descriptor = descriptorText({ blocks: BLOCKS });
    const build = await buildCodeRelease({
      inputs: inputs(descriptor, { 'scripts/blocks.js': 'export default {};\n' }),
      htmlContract: HTML_CONTRACT,
    });
    assert.equal(build.problems, undefined);
    const stored = JSON.parse(build.files.get('components/components.json').toString('utf8'));
    assert.deepEqual(stored.blocks, BLOCKS);
  });

  test('a release without the entry file is refused before upload', async () => {
    const build = await buildCodeRelease({
      inputs: inputs(descriptorText({ blocks: BLOCKS })),
      htmlContract: HTML_CONTRACT,
    });
    assert.match(build.problems.join('\n'), /CODE_ASSET_MISSING scripts\/blocks\.js/);
  });

  test('a release without the key is built as before', async () => {
    const build = await buildCodeRelease({ inputs: inputs(descriptorText()), htmlContract: HTML_CONTRACT });
    assert.equal(build.problems, undefined);
  });
});
