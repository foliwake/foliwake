// Lesson player (P3G-02, content-components.md §4.5). Bodies come from the real
// content generator (test/fixtures/content/lesson), so the player is tested
// against the generated HTML contract, not hand-written markup.
import '../isolate-ledger.js';
import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSite } from '../../dist/content/index.js';
import { useBrowser } from './setup.js';
import { requestedPaths, shell, statuses, waitForSettled } from './harness.js';

const ctx = useBrowser();
const bodies = {};

before(async () => {
  const cwd = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../fixtures/content/lesson');
  const site = await buildSite({ cwd });
  for (const page of site.pages) bodies[page.id] = page.body;
});

// Second lesson instance without its own h1 (same lesson, same IDs).
const secondInstance = () => bodies.other.replace(/^<h1>.*<\/h1>\n/, '');

async function load(body, options = {}) {
  const url = ctx.server.setPage('/page', shell(body));
  const opened = await ctx.open(options);
  if (options.viewport) await opened.page.setViewportSize(options.viewport);
  await opened.page.goto(url);
  if (options.javaScriptEnabled !== false) await waitForSettled(opened.page);
  return { ...opened, url };
}

const visibleSteps = (page, root = '[data-component="lesson"]') =>
  page.$eval(root, (section) =>
    [...section.querySelectorAll(':scope > [data-field="steps"] > [data-item]')].filter((s) => !s.hidden).map((s) => s.dataset.stepId),
  );

test('player shows one step at a time with previous/next, counter and focus on the new step title', async () => {
  const { page } = await load(bodies.lesson);
  assert.deepEqual(await statuses(page), ['ready']);
  const root = page.locator('[data-component="lesson"]');
  assert.deepEqual(await visibleSteps(page), ['S-intro']);
  assert.equal(await root.locator('.lesson-progress').textContent(), 'Шаг 1 из 2');
  assert.equal(await root.locator('.lesson-previous').isDisabled(), true);
  assert.equal(await root.locator('nav.lesson-nav').getAttribute('aria-label'), 'Шаги урока');

  await root.locator('.lesson-next').click();
  assert.deepEqual(await visibleSteps(page), ['S-check']);
  assert.equal(await root.locator('.lesson-progress').textContent(), 'Шаг 2 из 2');
  assert.equal(await root.locator('.lesson-next').isDisabled(), true);
  assert.equal(await page.evaluate(() => document.activeElement.textContent), 'Second step');

  // Keyboard only: focus the previous button and activate it.
  await root.locator('.lesson-previous').focus();
  await page.keyboard.press('Enter');
  assert.deepEqual(await visibleSteps(page), ['S-intro']);
  assert.equal(await page.evaluate(() => document.activeElement.textContent), 'First step');
  await page.keyboard.press('Tab'); // the title is focused; tab moves into the step
  await root.locator('.lesson-next').focus();
  await page.keyboard.press('Space');
  assert.deepEqual(await visibleSteps(page), ['S-check']);
});

test('question: check needs an answer; wrong and correct answers show the right feedback; retry resets', async () => {
  const { page } = await load(bodies.lesson);
  const root = page.locator('[data-component="lesson"]');
  await root.locator('.lesson-next').click();
  const form = root.locator('form[data-field="question"]');
  const check = form.locator('.lesson-check');
  const status = form.locator('.lesson-feedback');
  assert.equal(await form.locator('details[data-field="explanation"]').isHidden(), true);
  assert.equal(await check.isDisabled(), true);
  assert.equal(await status.getAttribute('role'), 'status');

  // Wrong answer, keyboard: focus the first radio, select it with Space, submit with Enter.
  await form.locator('input[value="a"]').focus();
  await page.keyboard.press('Space');
  assert.equal(await check.isDisabled(), false);
  await page.keyboard.press('Enter');
  assert.deepEqual(await status.locator('p').allTextContents(), ['Разберёмся', 'Why it is wrong.', 'Shared explanation.']);
  assert.equal(await form.locator('label[data-option-id="a"]').getAttribute('data-result'), 'wrong');
  assert.equal(await form.locator('label[data-option-id="b"]').getAttribute('data-result'), 'correct');
  assert.equal(await form.locator('label[data-option-id="b"] .lesson-mark').getAttribute('aria-label'), 'Верный ответ');
  assert.equal(await form.locator('input[value="b"]').isDisabled(), true);
  assert.equal(await check.isHidden(), true);
  assert.equal(await page.evaluate(() => document.activeElement.className), 'lesson-feedback');

  // Retry (the next tab stop): everything back to the unanswered state, focus on the first option.
  await page.keyboard.press('Tab');
  assert.equal(await page.evaluate(() => document.activeElement.className), 'lesson-retry');
  await page.keyboard.press('Enter');
  assert.equal(await status.textContent(), '');
  assert.equal(await form.locator('[data-result]').count(), 0);
  assert.equal(await form.locator('input:checked').count(), 0);
  assert.equal(await check.isDisabled(), true);
  assert.equal(await page.evaluate(() => document.activeElement.value), 'a');

  // Correct answer: verdict and the shared explanation only.
  await form.locator('label[data-option-id="b"]').click();
  await check.click();
  assert.deepEqual(await status.locator('p').allTextContents(), ['Верно', 'Shared explanation.']);
  assert.equal(await form.locator('[data-result="wrong"]').count(), 0);
});

test('the current attempt is kept when navigating away and back', async () => {
  const { page } = await load(bodies.lesson);
  const root = page.locator('[data-component="lesson"]');
  await root.locator('.lesson-next').click();
  const form = root.locator('form[data-field="question"]');
  await form.locator('label[data-option-id="a"]').click();
  await form.locator('.lesson-check').click();
  await root.locator('.lesson-previous').click();
  await root.locator('.lesson-next').click();
  assert.equal(await form.locator('input[value="a"]').isChecked(), true);
  assert.equal(await form.locator('.lesson-feedback p').first().textContent(), 'Разберёмся');
  assert.equal(await form.locator('.lesson-retry').isVisible(), true);

  // An unchecked selection is kept too.
  await form.locator('.lesson-retry').click();
  await form.locator('label[data-option-id="b"]').click();
  await root.locator('.lesson-previous').click();
  await root.locator('.lesson-next').click();
  assert.equal(await form.locator('input[value="b"]').isChecked(), true);
  assert.equal(await form.locator('.lesson-check').isDisabled(), false);
});

test('without JavaScript every step, image, question and explanation is readable in order', async () => {
  const { page } = await load(bodies.lesson, { javaScriptEnabled: false });
  assert.deepEqual(await visibleSteps(page), ['S-intro', 'S-check']);
  const steps = page.locator('[data-field="steps"] > [data-item]');
  assert.equal(await steps.nth(0).isVisible(), true);
  assert.equal(await steps.nth(1).isVisible(), true);
  assert.equal(await page.locator('[data-field="image"]').isVisible(), true);
  assert.equal(await page.locator('.lesson-nav, .lesson-check, .lesson-progress').count(), 0);
  const details = page.locator('details[data-field="explanation"]');
  assert.equal(await details.isVisible(), true);
  await details.locator('summary').click();
  assert.match(await details.textContent(), /Верный ответ: Right answer[\s\S]*Shared explanation\.[\s\S]*Why it is wrong\./);
  // Radios still work natively and submitting does not navigate (method=dialog).
  await page.locator('label[data-option-id="a"]').click();
  await page.locator('input[value="a"]').press('Enter');
  assert.equal(new URL(page.url()).search, '');
});

test('a failing lesson module leaves all content usable', async () => {
  ctx.server.override('/components/lesson/lesson.js', { status: 404, body: 'missing' });
  const { page } = await load(bodies.lesson);
  assert.deepEqual(await statuses(page), ['error']);
  assert.deepEqual(await visibleSteps(page), ['S-intro', 'S-check']);
  assert.equal(await page.locator('.lesson-nav').count(), 0);
  assert.equal(await page.locator('p[data-component-error="lesson"]').count(), 1);
  assert.equal(await page.locator('details[data-field="explanation"]').isVisible(), true);
});

test('a lesson with broken markup fails without hiding anything', async () => {
  const broken = bodies.lesson.replace(' data-correct="b"', '');
  const { page } = await load(broken);
  assert.deepEqual(await statuses(page), ['error']);
  assert.deepEqual(await visibleSteps(page), ['S-intro', 'S-check']);
  assert.equal(await page.locator('.lesson-check, .lesson-nav, .lesson-progress').count(), 0);
  assert.equal(await page.locator('details[data-field="explanation"]').isVisible(), true);
});

test('init twice adds no duplicate controls or handlers', async () => {
  const { page } = await load(bodies.lesson);
  await page.evaluate(async () => {
    const { default: init } = await import('/components/lesson/lesson.js');
    init(document.querySelector('[data-component="lesson"]'));
    init(document.querySelector('[data-component="lesson"]'));
  });
  const root = page.locator('[data-component="lesson"]');
  assert.equal(await root.locator('.lesson-nav').count(), 1);
  assert.equal(await root.locator('.lesson-progress').count(), 1);
  assert.equal(await root.locator('.lesson-check').count(), 1);
  await root.locator('.lesson-next').click(); // one handler: moves exactly one step
  assert.equal(await root.locator('.lesson-progress').textContent(), 'Шаг 2 из 2');
  await root.locator('label[data-option-id="a"]').click();
  await root.locator('.lesson-check').click();
  assert.equal(await root.locator('.lesson-feedback p').count(), 3);
  assert.equal(await root.locator('.lesson-mark').count(), 2);
});

test('two instances of the same lesson on one page: no cross-talk, assets loaded once', async () => {
  const { page, requests, url } = await load(`${bodies.lesson}\n${secondInstance()}`);
  assert.deepEqual(await statuses(page), ['ready', 'ready', 'ready']);
  const paths = requestedPaths(requests, url);
  assert.equal(paths.filter((p) => p === '/components/lesson/lesson.js').length, 1);
  assert.equal(paths.filter((p) => p === '/components/lesson/lesson.css').length, 1);

  const [first, second] = [page.locator('[data-component="lesson"]').nth(0), page.locator('[data-component="lesson"]').nth(1)];
  await first.locator('.lesson-next').click();
  assert.equal(await first.locator('.lesson-progress').textContent(), 'Шаг 2 из 2');
  assert.equal(await second.locator('.lesson-progress').textContent(), 'Шаг 1 из 1');

  // Same radio name and values in both forms: each form is its own radio group.
  await first.locator('label[data-option-id="a"]').click();
  await second.locator('label[data-option-id="b"]').click();
  assert.equal(await first.locator('input[value="a"]').isChecked(), true);
  assert.equal(await second.locator('input[value="b"]').isChecked(), true);
  await second.locator('.lesson-check').click();
  assert.equal(await second.locator('.lesson-feedback p').first().textContent(), 'Верно');
  assert.equal(await first.locator('.lesson-feedback').textContent(), '');
  assert.equal(await first.locator('.lesson-check').isDisabled(), false);
  // The accordion beside them still works.
  assert.equal(await page.locator('button.accordion-toggle-all').count(), 1);
});

test('narrow mobile layout has no horizontal overflow', async () => {
  const { page } = await load(bodies.lesson, { viewport: { width: 360, height: 740 } });
  const root = page.locator('[data-component="lesson"]');
  await root.locator('.lesson-next').click();
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  assert.ok(overflow <= 0, `horizontal overflow of ${overflow}px`);
});
