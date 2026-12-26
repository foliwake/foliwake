// "Move storage…" from What moves to the end of the run, in a real browser against the FIXTURE API, with
// core's storage procedures routed to storage-routes.js and the move's to storage-run-routes.js: the plan in
// numbers, Confirm with the "Pause publishing" choice (off by default) and the typed site ID, the start, the
// progress polled from `sites.storageMove`, Stop, the stopped and failed states with Resume, and the done
// state with the old copy kept. Cancel, Move back and Remove old copy come with the next update.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

import {
  assertNoSecret,
  field,
  fillR2,
  openDrawer,
  openStorage as openOn,
  startStorageBrowser,
  text,
} from './storage-browser.js';
import { MOVES, routeMove, START_CHANGED } from './storage-run-routes.js';

let env;

before(async () => {
  env = await startStorageBrowser();
});

after(async () => {
  await env?.close();
});

/** learn's Storage tab with the move routed; `move` and `plan` pick its first answers. */
async function openStorage({ summary = 'local', move = null, plan = 'copy', startError = null } = {}, viewport) {
  const before = (page) => routeMove(page, { move, plan, startError });
  const opened = await openOn(env, { summary, check: 'pass', before }, viewport);
  return { ...opened, moves: opened.extra };
}

/** Where to, filled with R2 and checked; Continue opens What moves. */
async function toWhatMoves(page) {
  const drawer = await openDrawer(page);
  await fillR2(drawer);
  await drawer.getByTestId('check-connection').click();
  await drawer.locator('[data-testid="target-check"][data-outcome="pass"]').waitFor();
  await drawer.getByTestId('move-continue').click();
  await drawer.getByTestId('move-step-what').waitFor();
  return drawer;
}

const go = (drawer) => drawer.getByTestId('move-continue');
const run = (page) => page.getByTestId('move-run');
const runIn = (page, state) => page.locator(`[data-testid="move-run"][data-state="${state}"]`);

test('What moves: the plan in numbers and what it includes, read for the checked target', async () => {
  const { page, context, moves } = await openStorage();
  const drawer = await toWhatMoves(page);
  const what = drawer.getByTestId('move-step-what');
  await what.getByTestId('move-plan-amount').waitFor();
  const shown = await text(what);
  assert.match(
    shown,
    /Every release of learn, older versions included, is copied to Cloudflare R2: 3,912 files, 2\.4 GB/,
  );
  const items = await drawer.getByTestId('move-plan-includes').getByRole('listitem').allInnerTexts();
  assert.deepEqual(items, [
    'Live',
    'Preview',
    '3 branch previews',
    '214 media files',
    '5 code releases',
    '8 site releases, older ones too',
  ]);
  assert.match(shown, /Nothing is deleted from this server’s disk/);
  assert.equal(moves.plans.length, 1);
  assert.equal(moves.plans[0].target.kind, 'r2');
  assert.equal(moves.plans[0].target.keyIdEnv, 'LEARN2_R2_KEY_ID', 'variable names, never values');
  assert.equal(await go(drawer).getAttribute('aria-disabled'), null);
  await drawer.getByRole('button', { name: 'Back' }).click();
  await drawer.getByTestId('move-step-where').waitFor();
  await context.close();
});

test('What moves: operations not finished are said; a refused plan keeps Continue closed with its reason', async () => {
  const { page, context, moves } = await openStorage({ plan: 'remarks' });
  let drawer = await toWhatMoves(page);
  await drawer.getByTestId('move-plan-amount').waitFor();
  assert.match(await text(drawer.getByTestId('move-step-what')), /2 operations of learn not finished yet/);
  moves.plan = 'refused';
  await drawer.getByRole('button', { name: 'Back' }).click();
  await go(drawer).click();
  const problem = drawer.getByTestId('move-plan-problem');
  await problem.waitFor();
  assert.equal(await problem.getAttribute('data-code'), 'STORAGE_MOVING');
  assert.match(await text(problem), /This move can’t start now\. A move of this site.s storage is not finished/);
  assert.equal(await go(drawer).getAttribute('aria-disabled'), 'true');
  assert.equal(await text(drawer.getByTestId('move-why-not')), 'This move can’t start now.');
  await go(drawer).click({ force: true });
  assert.equal(await drawer.getByTestId('move-step-confirm').count(), 0, 'Continue does nothing');
  await context.close();
});

test('Confirm: the recap, the warnings, pause publishing off by default, the typed ID gates the start', async () => {
  const { page, context, moves } = await openStorage({ plan: 'remarks' });
  const drawer = await toWhatMoves(page);
  await drawer.getByTestId('move-plan-amount').waitFor();
  await go(drawer).click();
  const confirm = drawer.getByTestId('move-step-confirm');
  await confirm.waitFor();
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'move-confirm-typed');
  const recap = await text(drawer.getByTestId('move-recap'));
  assert.match(recap, /From\s+Cloudflare R2, bucket foliwake-learn/);
  assert.match(recap, /To\s+This server’s disk, folder \/data\/storage\/foliwake-default-learn/);
  assert.match(recap, /What\s+Every release, older versions included: 3,912 files, 2\.4 GB\./);
  assert.match(recap, /Meanwhile\s+Visitors are not affected\. Publishing goes on while the files copy/);
  assert.match(recap, /After\s+learn uses this server’s disk\. The copy on Cloudflare R2 is kept\./);
  assert.match(await text(confirm), /it keeps reading the old bucket until its settings change/);
  const pause = drawer.getByRole('checkbox', { name: 'Pause publishing during the move' });
  assert.equal(await pause.isChecked(), false, 'off by default');
  await pause.check();
  assert.match(
    await text(drawer.getByTestId('move-recap')),
    /Meanwhile\s+Visitors are not affected\. Previews, publishing, rollbacks/,
  );
  assert.equal(await go(drawer).innerText(), 'Move storage');
  assert.equal(await go(drawer).getAttribute('aria-disabled'), 'true');
  assert.equal(await text(drawer.getByTestId('move-why-not')), 'Type the site ID first.');
  await field(drawer, 'Type learn to confirm').fill('lear');
  await go(drawer).click({ force: true });
  assert.deepEqual(moves.starts, [], 'nothing starts before the ID matches');
  await field(drawer, 'Type learn to confirm').fill(' learn ');
  assert.match(await text(confirm), /Matches the site ID\./);
  await context.close();
});

test('Move storage starts the move: the drawer closes and the progress shows, publishing paused', async () => {
  const { page, context, moves, bodies } = await openStorage();
  const drawer = await toWhatMoves(page);
  await drawer.getByTestId('move-plan-amount').waitFor();
  await go(drawer).click();
  await drawer.getByRole('checkbox', { name: 'Pause publishing during the move' }).check();
  await field(drawer, 'Type learn to confirm').fill('learn');
  await go(drawer).click();
  await drawer.waitFor({ state: 'detached' });
  await runIn(page, 'running').waitFor();
  assert.equal(moves.starts.length, 1);
  const [start] = moves.starts;
  assert.equal(start.confirm, 'learn');
  assert.deepEqual(start.expect, { from: 'fp-local-learn' });
  assert.equal(start.pausePublishing, true);
  assert.equal(start.target.secretEnv, 'LEARN2_R2_SECRET');
  await page.waitForFunction(() => document.activeElement?.id === 'move-run-status');
  assert.equal(await page.getByTestId('storage-summary').count(), 0, 'the run takes the summary’s place');
  assert.equal(await run(page).getAttribute('data-paused-publishing'), 'true');
  assert.match(await text(page.getByTestId('move-publishing')), /Publishing is paused for the move\./);
  await assertNoSecret(page, bodies);
  await context.close();
});

test('a start refused by core says why in Confirm; Back reads the plan again', async () => {
  const { page, context, moves } = await openStorage({ startError: START_CHANGED });
  const drawer = await toWhatMoves(page);
  await drawer.getByTestId('move-plan-amount').waitFor();
  await go(drawer).click();
  await field(drawer, 'Type learn to confirm').fill('learn');
  await go(drawer).click();
  const refused = drawer.getByTestId('move-start-refused');
  await refused.waitFor();
  assert.equal(await refused.getAttribute('role'), 'alert');
  assert.match(await text(refused), /The move did not start\. The site.s storage changed since the plan was made/);
  await drawer.getByRole('button', { name: 'Back' }).click();
  await drawer.getByTestId('move-plan-amount').waitFor();
  assert.equal(moves.plans.length, 2, 'the plan is read again');
  await context.close();
});

test('progress: the four steps and the counts, the line inked; Stop asks core and shows Stopping…', async () => {
  const { page, context, moves } = await openStorage({ move: MOVES.progress });
  await runIn(page, 'running').waitFor();
  assert.match(await text(page.getByTestId('move-headline')), /^Moving learn to Cloudflare R2\.$/);
  const steps = page.getByTestId('move-steps-run');
  assert.match(await text(steps.locator('[data-step="copy"]')), /Copy files\s*: Now\s+1,284 of 3,912 files/);
  assert.equal(await steps.locator('[data-step="verify"]').getAttribute('data-state'), 'todo');
  assert.match(await text(steps.locator('[data-step="switch"]')), /Switch learn to Cloudflare R2/);
  assert.match(await text(page.getByTestId('move-route')), /From\s+This server’s disk\s+To\s+Cloudflare R2/);
  const ink = await page.getByTestId('move-route-ink').evaluate((el) => el.style.width);
  assert.equal(ink, '27.9%', 'the copied share of 85% of the line');
  assert.match(await text(page.getByTestId('move-publishing')), /Publishing goes on while the files copy/);
  assert.equal(await page.locator('#move-run-status').getAttribute('role'), 'status');
  assert.equal(await page.getByRole('button', { name: 'Reset storage…' }).count(), 0, 'no reset while it moves');
  assert.match(await text(page.getByTestId('storage-owner-waits')), /come back once the move has ended/);
  await page.getByTestId('move-stop').click();
  await page.getByTestId('move-stop').filter({ hasText: 'Stopping…' }).waitFor();
  assert.deepEqual(moves.stops, [{ site: 'learn', move: MOVES.progress.id }]);
  assert.equal(await page.getByTestId('move-stop').isDisabled(), true);
  moves.move = MOVES.verify;
  await steps.locator('[data-step="verify"][data-state="run"]').waitFor();
  assert.match(await text(steps.locator('[data-step="verify"]')), /1,700 of 3,912 files/);
  moves.move = MOVES.switch;
  await steps.locator('[data-step="switch"][data-state="run"]').waitFor();
  assert.equal(await page.getByTestId('move-stop').isDisabled(), true, 'the switch can’t be stopped');
  assert.match(await text(run(page)), /The switch can’t be stopped; it takes a moment\./);
  await context.close();
});

test('stopped: amber, the old place still serves, Resume goes on from the next file', async () => {
  const { page, context, moves } = await openStorage({ move: MOVES.stoppedPaused });
  await runIn(page, 'stopped').waitFor();
  const shown = await text(run(page));
  assert.match(shown, /The move was stopped at \d\d:\d\d\. 1,284 of 3,912 files are on Cloudflare R2\./);
  assert.match(shown, /learn still uses this server’s disk\. Visitors are not affected\. Publishing is open again/);
  assert.match(shown, /Resume goes on from file 1,285; copied files are checked, not copied again\./);
  assert.match(shown, /Cancelling a move, which deletes the partial copy, comes in the next update\./);
  assert.equal(await page.getByTestId('move-route').getAttribute('data-state'), 'stopped');
  assert.equal(await page.locator('[data-step="copy"]').getAttribute('data-state'), 'paused');
  assert.equal(await page.getByRole('button', { name: /Cancel/ }).count(), 0, 'no Cancel yet');
  await page.getByTestId('move-resume').click();
  await runIn(page, 'running').waitFor();
  assert.deepEqual(moves.resumes, [{ site: 'learn', move: MOVES.stopped.id }]);
  await context.close();
});

test('failed: crimson, core’s fixed text and tries; a stalled run stopped unexpectedly', async () => {
  const { page, context, moves } = await openStorage({ move: MOVES.failed });
  await runIn(page, 'failed').waitFor();
  const alert = run(page).getByRole('alert');
  assert.match(await text(alert), /The move stopped while copying\. 2,140 of 3,912 files are on Cloudflare R2\./);
  assert.match(await text(alert), /The new storage did not answer\. .* Tried 3 times, the last at \d\d:\d\d\./);
  assert.equal(await page.getByTestId('move-error').getAttribute('data-code'), 'STORAGE_TARGET_CHECK_FAILED');
  assert.equal(await page.getByTestId('move-route').getAttribute('data-state'), 'failed');
  assert.equal(await page.locator('[data-step="copy"]').getAttribute('data-state'), 'failed');
  assert.match(await text(page.getByTestId('move-where-now')), /learn still uses this server’s disk/);
  moves.move = MOVES.stalled;
  await page.reload(); // a move that waits for the owner is read every 30 seconds only
  await page.getByText('The move stopped unexpectedly.').waitFor();
  assert.match(await text(page.getByTestId('move-error')), /Its process is gone\. Resume settles it/);
  await context.close();
});

test('done: the result on the summary, the summary read again, the old copy kept; publishing open again', async () => {
  const { page, context, moves, storage } = await openStorage({ summary: 'local', move: MOVES.finishing });
  await runIn(page, 'finishing').waitFor();
  assert.match(await text(run(page)), /The site is switched over; the last steps finish by themselves\./);
  storage.summary = 'moved';
  moves.move = MOVES.donePaused;
  const done = page.getByTestId('move-done');
  await done.waitFor();
  await page.locator('[data-testid="storage-summary"][data-kind="r2"]').waitFor();
  const line = await text(done);
  assert.match(line, /Moved to Cloudflare R2 today at \d\d:\d\d\. 3,912 files copied and checked\./);
  assert.match(line, /Live and preview now come from Cloudflare R2\. Publishing is open again\./);
  assert.match(await text(page.getByTestId('storage-summary')), /Varnish did not refresh/);
  assert.match(await text(page.getByTestId('storage-last-check')), /checked by the move/);
  const old = await text(page.getByTestId('move-old-copy'));
  assert.match(old, /The old copy is kept/);
  assert.match(old, /The copy on this server’s disk stays as it was today at \d\d:\d\d; nothing was deleted/);
  assert.match(old, /Moving back to it and removing it come in the next update\./);
  assert.match(old, /with a media catalog cannot move back/);
  assert.equal(await page.getByRole('button', { name: /Move back|Remove old copy/ }).count(), 0);
  assert.equal(await page.getByRole('button', { name: 'Move storage…' }).isDisabled(), true);
  await context.close();
});

/** Waits until `check()` holds (a route's records, which live in this process). */
async function until(check, what) {
  for (let i = 0; i < 200 && !check(); i += 1) await new Promise((resolve) => setTimeout(resolve, 25));
  assert.ok(check(), what);
}

test('answers that arrive out of order: an older read never puts back a state the move has left', async () => {
  const { page, context, moves } = await openStorage({ move: MOVES.progress });
  await runIn(page, 'running').waitFor();
  moves.hold = true;
  await until(() => moves.held.length === 1, 'a poll is on its way');
  await page.getByTestId('move-stop').click();
  await until(() => moves.held.length === 2, 'the read after Stop is on its way');
  const [older, newer] = moves.held;
  assert.deepEqual([older.move.state, newer.move.state], ['running', 'stopping']);
  moves.hold = false;
  newer.release();
  await runIn(page, 'stopping').waitFor();
  older.release();
  await page.waitForTimeout(300);
  assert.equal(await run(page).getAttribute('data-state'), 'stopping', 'the older answer is dropped');
  await context.close();
});

test('Resume clicked twice, its follow-up read delayed: one request, the button busy until the read', async () => {
  const { page, context, moves } = await openStorage({ move: MOVES.stopped });
  await runIn(page, 'stopped').waitFor();
  moves.hold = true;
  const resume = page.getByTestId('move-resume');
  await resume.evaluate((button) => {
    button.click();
    button.click();
  });
  await until(() => moves.held.some((read) => read.move.state === 'running'), 'the read after Resume');
  assert.equal(await resume.innerText(), 'Resuming…');
  assert.equal(await resume.isDisabled(), true, 'busy until the move was read again');
  await resume.evaluate((button) => button.click());
  await page.waitForTimeout(200);
  assert.equal(moves.resumes.length, 1, 'one Resume sent');
  moves.hold = false;
  for (const read of moves.held) read.release();
  await runIn(page, 'running').waitFor();
  assert.equal(moves.resumes.length, 1);
  await context.close();
});

test('a follow-up read that never answers: a newer poll that answers unlocks Resume', async () => {
  const { page, context, moves } = await openStorage({ move: MOVES.stopped });
  await runIn(page, 'stopped').waitFor();
  moves.hold = true;
  const resume = page.getByTestId('move-resume');
  await resume.click();
  await until(() => moves.held.some((read) => read.move.state === 'running'), 'the read after Resume waits');
  assert.equal(await resume.innerText(), 'Resuming…');
  moves.hold = false;
  moves.move = MOVES.failed;
  await runIn(page, 'failed').waitFor({ timeout: 10_000 });
  await page.getByTestId('move-resume').filter({ hasText: 'Resume the move' }).waitFor();
  assert.equal(await resume.isDisabled(), false, 'unlocked while the old read still has no answer');
  assert.equal(moves.resumes.length, 1);
  await context.close();
});

test('a move that is done before the first read after its start still reads the summary again', async () => {
  const { page, context, moves, storage } = await openStorage();
  moves.startsAs = MOVES.done;
  const drawer = await toWhatMoves(page);
  await drawer.getByTestId('move-plan-amount').waitFor();
  await go(drawer).click();
  await field(drawer, 'Type learn to confirm').fill('learn');
  storage.summary = 'moved';
  await go(drawer).click();
  await page.getByTestId('move-done').waitFor();
  await page.locator('[data-testid="storage-summary"][data-kind="r2"]').waitFor();
  assert.match(await text(page.getByTestId('storage-sentence')), /Cloudflare R2 bucket foliwake-learn2/);
  await context.close();
});

/** Makes the page hidden or shown, as a switch of browser tab does. */
const setHidden = (page, hidden) =>
  page.evaluate((value) => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => value });
    document.dispatchEvent(new Event('visibilitychange'));
  }, hidden);

test('polling: once a second while a move runs, nothing while the page is hidden, at once when shown again', async () => {
  const { page, context, moves } = await openStorage({ move: MOVES.progress });
  await runIn(page, 'running').waitFor();
  await until(() => moves.reads >= 3, 'a read every second while it runs');
  await setHidden(page, true);
  await page.waitForTimeout(300);
  const hidden = moves.reads;
  await page.waitForTimeout(2500);
  assert.equal(moves.reads, hidden, 'a hidden page reads nothing');
  await setHidden(page, false);
  await until(() => moves.reads === hidden + 1, 'shown again: one read at once');
  await context.close();
});

test('polling: without a move only the first read in the first seconds; it stops when the tab is left', async () => {
  const { page, context, moves } = await openStorage();
  await page.getByTestId('storage-summary').waitFor();
  await page.waitForTimeout(2500);
  assert.equal(moves.reads, 1, 'no move: the next read is half a minute away');
  await page.evaluate(() => (window.location.hash = '#/sites/learn/settings/addresses'));
  await page.getByRole('button', { name: 'Save addresses' }).waitFor();
  assert.equal(moves.reads, 1);
  await context.close();
});

test('on a phone the run and its failure fit the screen, nothing scrolls sideways', async () => {
  for (const move of [MOVES.paused, MOVES.failed]) {
    const { page, context } = await openStorage({ move }, { width: 390, height: 844 });
    await run(page).waitFor();
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    assert.ok(overflow <= 0, `${move.state}: no sideways scroll`);
    const button = page.getByTestId(move.state === 'failed' ? 'move-resume' : 'move-stop');
    assert.ok((await button.boundingBox()).height >= 44, 'a 44 px target');
    await context.close();
  }
});

test('no page errors', () => {
  assert.deepEqual(env.problems, []);
});
