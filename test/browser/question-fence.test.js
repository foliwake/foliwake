// HTML contract 1 compatibility of the fence-form question (content-components.md §4.6,
// "HTML-contract decision"): a frontend that only knows contract 1 — this repository's
// components/question/question.js, byte-identical to e7cd995 (asserted below) — receives
// generator output of the fence form. Single-answer questions are enhanced exactly like the
// `:::question` card (check / retry / correct and wrong feedback). A multiple-answer question
// is refused by that script BEFORE it changes the DOM (no single correct option, no radios):
// the loader marks the root "error" and the complete no-JavaScript markup — every checkbox,
// the answer line and the explanation in the native <details> — stays visible and usable.
import '../isolate-ledger.js';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSite } from '../../dist/content/index.js';
import { useBrowser } from './setup.js';
import { shell, statuses, waitForSettled } from './harness.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const ctx = useBrowser();
const bodies = {};
let dir;

const fence = (fields) => ['```component', 'name: question', 'version: "1"', ...fields, '```'].join('\n');
const SINGLE = fence(['id: q-single', 'select: single', 'prompt: Can you start moving?', 'options:', '  a1: "Yes"', '  a2: "No, stay"', 'correct: a2', 'explanation: While the arm is raised, nobody moves.']);
const MULTIPLE = fence(['id: q-multi', 'select: multiple', 'prompt: Where may you go?', 'options:', '  a1: Left', '  a2: Straight', '  a3: Right', 'correct: a2, a3', 'explanation: Straight and right.']);

before(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'fw-question-fence-browser-'));
  await mkdir(path.join(dir, 'content'), { recursive: true });
  const front = (id) => `---\nid: ${id}\npath: /${id}\ntitle: ${id}\nlang: en\n---\n# ${id}\n\n`;
  await writeFile(path.join(dir, 'content', 'single.md'), `${front('single')}${SINGLE}\n`);
  await writeFile(path.join(dir, 'content', 'multiple.md'), `${front('multiple')}${MULTIPLE}\n`);
  const site = await buildSite({ cwd: dir });
  for (const page of site.pages) {
    assert.deepEqual(page.diagnostics.filter((d) => d.severity === 'error'), [], page.source);
    bodies[page.id] = page.body;
  }
});

after(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
});

async function load(body) {
  const url = ctx.server.setPage('/page', shell(body));
  const opened = await ctx.open();
  await opened.page.goto(url);
  await waitForSettled(opened.page);
  return opened;
}

// sha256 of `git show e7cd995:components/question/question.js` (pinned: test runs may have no .git).
const QUESTION_JS_E7CD995 = '412a4921ac105bbd40d88841016828398d445d533f33d3ce4608781e02e09a74';

test('the frontend under test is the contract-1 question.js of e7cd995, unchanged', async () => {
  const now = createHash('sha256').update(await readFile(path.join(REPO, 'components/question/question.js'))).digest('hex');
  assert.equal(now, QUESTION_JS_E7CD995);
});

test('single fence question: enhanced by the contract-1 script; wrong then right answer give the expected feedback', async () => {
  const { page } = await load(bodies.single);
  assert.deepEqual(await statuses(page), ['ready']);
  const form = page.locator('[data-question-id="q-single"] form[data-field="question"]');
  assert.equal(await form.locator('details[data-field="explanation"]').isHidden(), true);
  await form.locator('input[value="a1"]').check();
  await form.locator('.question-check').click();
  const status = form.locator('.question-feedback');
  assert.equal(await status.getAttribute('data-result'), 'wrong');
  assert.match(await status.textContent(), /Not quite.*Correct answer: No, stay.*While the arm is raised/s);
  await form.locator('.question-retry').click();
  await form.locator('input[value="a2"]').check();
  await form.locator('.question-check').click();
  assert.equal(await status.getAttribute('data-result'), 'correct');
  assert.match(await status.textContent(), /^Correct/);
});

test('multiple fence question: the contract-1 script refuses before touching the DOM; the no-JS markup stays complete', async () => {
  const { page } = await load(bodies.multiple);
  assert.deepEqual(await statuses(page), ['error']);
  const section = page.locator('[data-question-id="q-multi"]');
  assert.equal(await section.locator('.question-check').count(), 0, 'no controls were added');
  assert.equal(await section.locator('input[type="checkbox"]').count(), 3);
  const details = section.locator('details[data-field="explanation"]');
  assert.equal(await details.isVisible(), true);
  await details.locator('summary').click();
  assert.match(await details.locator('[data-field="answer"]').textContent(), /Correct answers: Straight, Right/);
  // Still usable: several answers can be ticked.
  await section.locator('input[value="a2"]').check();
  await section.locator('input[value="a3"]').check();
  assert.equal(await section.locator('input:checked').count(), 2);
});
