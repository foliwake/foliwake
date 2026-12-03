// Frontend descriptor compatibility for the block-only `question` component
// (markdown-authoring-plan.md §14): an old frontend descriptor (hero,
// accordion, lesson) stays valid for `check` and `code prepare`; a page that
// uses `question` needs a frontend that declares it — `check` reports it, and
// publication/preview refuse code that lacks it (same "used ⇒ declared" rule).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { COMPONENT_SCHEMAS, buildSite } from '../../dist/content/index.js';
import { validateDescriptor } from '@foliwake/release-formats/descriptor';
import { checkUsedComponents } from '../../dist/content/descriptor-check.js';
import { assertComponentsDeclared, buildCodeRelease } from '../../dist/publish/code.js';
import { fixtureCwd } from './helpers.js';
import { HTML_CONTRACT } from '../../dist/publish/records.js';

const OLD = { htmlContract: 1, components: { hero: { css: false, js: false }, accordion: { css: false, js: false }, lesson: { css: false, js: false } } };
const WITH_QUESTION = { ...OLD, components: { ...OLD.components, question: { css: false, js: false } } };

const descriptorDiagnostics = (descriptor) =>
  validateDescriptor({ readText: async () => JSON.stringify(descriptor), hasFile: async () => false, htmlContract: 1, schemaNames: Object.keys(COMPONENT_SCHEMAS) });

test('the catalogue that every frontend must declare is unchanged (question is not in it)', () => {
  assert.deepEqual(Object.keys(COMPONENT_SCHEMAS).sort(), ['accordion', 'hero', 'lesson']);
});

test('an old frontend descriptor (no question) is still valid for check and code prepare', async () => {
  assert.deepEqual(await descriptorDiagnostics(OLD), []);
  assert.deepEqual(await descriptorDiagnostics(WITH_QUESTION), []);
  const inputs = new Map([
    ['scripts/components.js', Buffer.from('export {};\n')],
    ['styles/styles.css', Buffer.from('body{}\n')],
    ['components/components.json', Buffer.from(JSON.stringify(OLD))],
  ]);
  const built = await buildCodeRelease({ inputs, htmlContract: HTML_CONTRACT });
  assert.equal(built.ok ?? true, true, JSON.stringify(built.problems ?? built.diagnostics ?? null));
});

async function siteWith(descriptor, withQuestion) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'fw-authoring-desc-'));
  await mkdir(path.join(dir, 'content'), { recursive: true });
  await mkdir(path.join(dir, 'components'), { recursive: true });
  await writeFile(path.join(dir, 'components', 'components.json'), JSON.stringify(descriptor));
  const body = withQuestion
    ? ':::question\n\n## Q?\n\n- [ ] a\n- [x] b\n\n> Because.\n\n:::\n'
    : 'Text.\n';
  await writeFile(path.join(dir, 'content', 'p.md'), `---\nid: p\npath: /p\ntitle: P\nauthoring: blocks-v1\n---\n# P\n\n${body}`);
  return dir;
}

test('check: a page using question with a frontend that does not declare it → CODE_COMPONENT_NOT_DECLARED; others unaffected', async () => {
  for (const [descriptor, withQuestion, expected] of [
    [OLD, true, ['CODE_COMPONENT_NOT_DECLARED']],
    [OLD, false, []],
    [WITH_QUESTION, true, []],
  ]) {
    const dir = await siteWith(descriptor, withQuestion);
    try {
      const site = await buildSite({ cwd: dir });
      const used = await checkUsedComponents({ cwd: dir, pages: site.pages });
      assert.deepEqual(used.map((d) => d.code), expected);
      if (expected.length) {
        assert.equal(used[0].component, 'question');
        assert.equal(used[0].file, 'content/p.md');
        assert.equal(used[0].severity, 'error');
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

test('the used ⇒ declared helper (used by publish and promotion) refuses code whose descriptor lacks question (INCOMPATIBLE_HTML_CONTRACT); delivery is covered by test/integration/authoring-blocks-delivery.test.js', () => {
  const entries = [{ page_id: 'p', metadata: { components: ['question'] } }];
  assert.throws(() => assertComponentsDeclared(entries, OLD, 'cd_x'), (error) => error.code === 'INCOMPATIBLE_HTML_CONTRACT' && /question/.test(error.message));
  assert.doesNotThrow(() => assertComponentsDeclared(entries, WITH_QUESTION, 'cd_x'));
  assert.doesNotThrow(() => assertComponentsDeclared([{ page_id: 'q', metadata: { components: ['hero'] } }], OLD, 'cd_x'));
});

test('the repository frontend declares question with its assets', async () => {
  const repo = path.resolve(fixtureCwd('authoring'), '../../../..');
  const descriptor = JSON.parse(await readFile(path.join(repo, 'components', 'components.json'), 'utf8'));
  assert.deepEqual(descriptor.components.question, { css: true, js: true });
  const diagnostics = await validateDescriptor({
    readText: async () => JSON.stringify(descriptor),
    hasFile: async (relative) => readFile(path.join(repo, relative)).then(() => true, () => false),
    htmlContract: 2,
    schemaNames: Object.keys(COMPONENT_SCHEMAS),
  });
  assert.deepEqual(diagnostics, []);
});
