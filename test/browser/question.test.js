// Standalone question card (markdown-authoring-plan.md §8–§10). Bodies come
// from the real content generator (`:::question` blocks), so the enhancement
// is tested against the generated HTML, not hand-written markup.
import '../isolate-ledger.js';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSite } from '../../dist/content/index.js';
import { useBrowser } from './setup.js';
import { shell, statuses, waitForSettled } from './harness.js';

const ctx = useBrowser();
const bodies = {};
let dir;

const QUESTION = (n) => `:::question\n\n## Question ${n}?\n\n- [ ] Wrong ${n}\n- [x] Right ${n}\n- [ ] Also wrong ${n}\n\n> Because ${n}.\n\n:::`;

before(async () => {
  const fixtures = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../fixtures/content/authoring');
  dir = await mkdtemp(path.join(os.tmpdir(), 'fw-question-browser-'));
  await mkdir(path.join(dir, 'content', 'images'), { recursive: true });
  await copyFile(path.join(fixtures, 'content', 'images', 'road.jpg'), path.join(dir, 'content', 'images', 'road.jpg'));
  const front = (id) => `---\nid: ${id}\npath: /${id}\ntitle: ${id}\nlang: en\nauthoring: blocks-v1\n---\n# ${id}\n\n`;
  await writeFile(path.join(dir, 'content', 'one.md'), `${front('one')}Intro.\n\n${QUESTION(1)}\n\nAfter.\n`);
  await writeFile(path.join(dir, 'content', 'two.md'), `${front('two')}Intro.\n\n${QUESTION(1)}\n\nBetween.\n\n${QUESTION(2)}\n\nEnd.\n`);
  const site = await buildSite({ cwd: dir });
  for (const page of site.pages) {
    assert.deepEqual(page.diagnostics.filter((d) => d.severity === 'error'), [], page.source);
    bodies[page.id] = page.body;
  }
});

after(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
});

async function load(body, options = {}) {
  const url = ctx.server.setPage('/page', shell(body));
  const opened = await ctx.open(options);
  await opened.page.goto(url);
  if (options.javaScriptEnabled !== false) await waitForSettled(opened.page);
  return { ...opened, url };
}

test('without JavaScript: prompt, all answers and the native <details> with the answer and explanation are there', async () => {
  const { page } = await load(bodies.one, { javaScriptEnabled: false });
  const form = page.locator('[data-component="question"] form[data-field="question"]');
  assert.equal(await form.locator('legend').textContent(), 'Question 1?');
  assert.equal(await form.locator('input[type="radio"]').count(), 3);
  const details = form.locator('details[data-field="explanation"]');
  assert.equal(await details.isVisible(), true);
  assert.equal(await details.locator('summary').textContent(), 'Answer and explanation');
  await details.locator('summary').click();
  assert.match(await details.locator('[data-field="answer"]').textContent(), /Correct answer: Right 1/);
  assert.equal(await details.locator('[data-field="feedback"]').textContent(), 'Because 1.');
  assert.equal(await page.locator('.question-check').count(), 0);
});

test('keyboard only: choose with arrows, check with Enter, result announced and focused, retry resets', async () => {
  const { page } = await load(bodies.one);
  assert.deepEqual(await statuses(page), ['ready']);
  const form = page.locator('form[data-field="question"]');
  const check = form.locator('.question-check');
  const status = form.locator('.question-feedback');
  assert.equal(await form.locator('details[data-field="explanation"]').isHidden(), true);
  assert.equal(await check.isDisabled(), true);
  assert.equal(await status.getAttribute('role'), 'status');

  // Wrong answer: focus the first radio, select it, submit with Enter.
  await form.locator('input[value="1"]').focus();
  await page.keyboard.press('Space');
  assert.equal(await check.isDisabled(), false);
  await page.keyboard.press('Enter');
  assert.equal(await status.getAttribute('data-result'), 'wrong');
  assert.match(await status.textContent(), /Not quite.*Correct answer: Right 1.*Because 1\./s);
  assert.equal(await page.evaluate(() => document.activeElement.classList.contains('question-feedback')), true);
  assert.equal(await form.locator('[data-result="correct"] .question-mark').getAttribute('aria-label'), 'Correct answer');
  assert.equal(await form.locator('[data-result="wrong"] .question-mark').getAttribute('aria-label'), 'Wrong answer');

  // Retry is the next tab stop.
  await page.keyboard.press('Tab');
  assert.equal(await page.evaluate(() => document.activeElement.className), 'question-retry');
  await page.keyboard.press('Enter');
  assert.equal(await page.evaluate(() => document.activeElement.value), '1');
  assert.equal(await check.isDisabled(), true);
  assert.equal(await form.locator('input:checked').count(), 0);

  // Right answer with the arrow key, then Enter.
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  assert.equal(await status.getAttribute('data-result'), 'correct');
  assert.match(await status.textContent(), /^Correct/);
});

test('two questions on one page are independent: separate selections and results', async () => {
  const { page } = await load(bodies.two);
  assert.deepEqual(await statuses(page), ['ready', 'ready']);
  const forms = page.locator('form[data-field="question"]');
  assert.equal(await forms.count(), 2);
  await forms.nth(0).locator('input[value="2"]').check();
  await forms.nth(0).locator('.question-check').click();
  assert.equal(await forms.nth(0).locator('.question-feedback').getAttribute('data-result'), 'correct');
  // The second question is untouched: nothing selected, its check disabled, no result.
  assert.equal(await forms.nth(1).locator('input:checked').count(), 0);
  assert.equal(await forms.nth(1).locator('.question-check').isDisabled(), true);
  assert.equal(await forms.nth(1).locator('.question-feedback').getAttribute('data-result'), null);
  await forms.nth(1).locator('input[value="1"]').check();
  await forms.nth(1).locator('.question-check').click();
  assert.equal(await forms.nth(1).locator('.question-feedback').getAttribute('data-result'), 'wrong');
  assert.equal(await forms.nth(0).locator('.question-feedback').getAttribute('data-result'), 'correct');
});

test('broken markup: init fails before changing the DOM; the content stays readable', async () => {
  const broken = bodies.one.replace(/ data-correct="\d+"/, '');
  const { page } = await load(broken);
  assert.deepEqual(await statuses(page), ['error']);
  assert.equal(await page.locator('details[data-field="explanation"]').isVisible(), true);
  assert.equal(await page.locator('.question-check').count(), 0);
});
