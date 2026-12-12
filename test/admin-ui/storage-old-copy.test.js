// Cancel a stopped or failed move, and the kept old copy (Move back…, Remove old copy…), in a real browser
// against the FIXTURE API, with core's storage procedures routed to storage-routes.js, the move's to
// storage-run-routes.js and the cancel's and the removal's to storage-old-copy-routes.js: the confirmation
// before a cancel, its run and its result (refs left alone included), core's refusals in its fixed words, the
// old copy panel, Move back through Confirm with the pause choice, and the removal with the typed site ID.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

import { assertNoSecret, openStorage as openOn, startStorageBrowser, text } from './storage-browser.js';
import {
  CANCEL_MOVES,
  CANCEL_OPS,
  CANCELLABLE,
  REFUSALS,
  REMOVE_OPS,
  routeOldCopy,
} from './storage-old-copy-routes.js';
import { OLD_COPY } from './storage-routes.js';
import { MOVES, routeMove } from './storage-run-routes.js';

let env;

before(async () => {
  env = await startStorageBrowser();
});

after(async () => {
  await env?.close();
});

/** learn's Storage tab with the move, the cancel and the removal routed. */
async function openStorage({ summary = 'local', move = null, old = {} } = {}, viewport) {
  const before = async (page, storage) => {
    const moves = await routeMove(page, { move });
    const side = await routeOldCopy(page, { moves, storage }, old);
    return { moves, side };
  };
  const opened = await openOn(env, { summary, check: 'pass', before }, viewport);
  return { ...opened, ...opened.extra };
}

const run = (page) => page.getByTestId('move-run');
const runIn = (page, state) => page.locator(`[data-testid="move-run"][data-state="${state}"]`);
const oldCopy = (page) => page.getByTestId('move-old-copy');

/** Opens "Cancel the move…", types the site ID and confirms. */
async function confirmCancel(page) {
  await page.getByTestId('move-cancel').click();
  const dialog = page.getByTestId('move-cancel-dialog');
  await dialog.getByRole('textbox', { name: 'Type learn to confirm' }).fill('learn');
  await dialog.getByTestId('move-cancel-confirm').click();
}

/** Makes the page hidden or shown, as a switch of browser tab does. */
const setHidden = (page, hidden) =>
  page.evaluate((value) => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => value });
    document.dispatchEvent(new Event('visibilitychange'));
  }, hidden);

/** Waits until `check()` holds (a route's records, which live in this process). */
async function until(check, what) {
  for (let i = 0; i < 200 && !check(); i += 1) await new Promise((resolve) => setTimeout(resolve, 25));
  assert.ok(check(), what);
}

test('stopped: Cancel asks first, says what is deleted and what is not; Keep the move sends nothing', async () => {
  const { page, context, side } = await openStorage({ move: CANCELLABLE.stopped });
  await runIn(page, 'stopped').waitFor();
  assert.match(await text(run(page)), /Cancel deletes the partial copy on Cloudflare R2\./);
  await page.getByTestId('move-cancel').click();
  const dialog = page.getByRole('dialog', { name: 'Cancel the move?' });
  await dialog.waitFor();
  const shown = await text(dialog);
  assert.match(shown, /The partial copy on Cloudflare R2 is deleted\./);
  assert.match(shown, /Every file this move added there is deleted \(1,284 files copied so far\)/);
  assert.match(shown, /learn keeps using this server’s disk; nothing there is touched\./);
  await dialog.getByRole('button', { name: 'Keep the move' }).click();
  await dialog.waitFor({ state: 'detached' });
  assert.deepEqual(side.cancels, [], 'nothing sent');
  await context.close();
});

test('cancel: its run takes the summary’s place, then its result stands above the summary', async () => {
  const { page, context, moves, side } = await openStorage({ move: CANCELLABLE.failed });
  await runIn(page, 'failed').waitFor();
  await confirmCancel(page);
  await runIn(page, 'cancelling').waitFor();
  assert.deepEqual(side.cancels, [{ site: 'learn', move: MOVES.failed.id }]);
  const cancelling = await text(run(page));
  assert.match(cancelling, /Cancelling the move to Cloudflare R2\./);
  assert.match(cancelling, /The files this move added to Cloudflare R2 are being deleted\. learn still uses this/);
  assert.match(await text(page.getByTestId('storage-owner-waits')), /come back once the move has ended/);
  side.cancelOp = { ...CANCEL_OPS.done, id: 'op_cancel_1' };
  moves.move = CANCEL_MOVES.cancelled;
  const line = page.getByTestId('move-cancelled');
  await line.waitFor();
  const said = await text(line);
  assert.match(said, /^The move to Cloudflare R2 was cancelled today at \d\d:\d\d\. /);
  assert.match(said, / 1,284 files it had added there were deleted\. learn still uses this server’s disk\.$/);
  assert.equal(await page.getByTestId('move-cancel-refs-left').count(), 0);
  await page.locator('[data-testid="storage-summary"][data-kind="local"]').waitFor();
  await page.getByRole('button', { name: 'Reset storage…' }).waitFor();
  await context.close();
});

test('Cancel needs the site ID typed; the dialog starts empty each time it opens', async () => {
  const { page, context, side } = await openStorage({ move: CANCELLABLE.stopped });
  await runIn(page, 'stopped').waitFor();
  await page.getByTestId('move-cancel').click();
  const dialog = page.getByTestId('move-cancel-dialog');
  const typed = dialog.getByRole('textbox', { name: 'Type learn to confirm' });
  await page.waitForFunction(() => document.activeElement?.id === 'move-cancel-typed');
  const go = dialog.getByTestId('move-cancel-confirm');
  assert.equal(await go.getAttribute('aria-disabled'), 'true');
  assert.equal(await text(dialog.getByTestId('move-cancel-why')), 'Type the site ID first.');
  await typed.fill('lear');
  await go.click({ force: true }); // focusable while closed, so its reason is read; a click sends nothing
  await dialog.getByRole('button', { name: 'Keep the move' }).click();
  await page.getByTestId('move-cancel').click();
  assert.equal(await typed.inputValue(), '', 'typed again from empty');
  assert.deepEqual(side.cancels, [], 'nothing sent without the site ID');
  await typed.fill('learn');
  assert.equal(await go.getAttribute('aria-disabled'), null);
  await go.click();
  await until(() => side.cancels.length === 1, 'one cancel sent');
  assert.deepEqual(side.cancels, [{ site: 'learn', move: MOVES.stopped.id }]);
  await context.close();
});

test('the cancel dialog belongs to its move: another move read meanwhile closes it, nothing is sent', async () => {
  const { page, context, moves, side } = await openStorage({ move: CANCELLABLE.stopped });
  await runIn(page, 'stopped').waitFor();
  await page.getByTestId('move-cancel').click();
  const dialog = page.getByTestId('move-cancel-dialog');
  await dialog.getByRole('textbox', { name: 'Type learn to confirm' }).fill('learn');
  // Hidden meanwhile: another client cancels this move, then starts and stops another one.
  await setHidden(page, true);
  const other = { ...CANCELLABLE.stopped, id: 'sm_fedcba9876543210fedcba9876543210' };
  moves.move = other;
  await setHidden(page, false);
  await dialog.waitFor({ state: 'detached' });
  assert.deepEqual(side.cancels, [], 'the other move is never cancelled by this dialog');
  await confirmCancel(page);
  await until(() => side.cancels.length === 1, 'a cancel confirmed for the other move');
  assert.deepEqual(side.cancels, [{ site: 'learn', move: other.id }]);
  await context.close();
});

test('a cancelled move back: refs put back, and refs someone else changed left alone, said as such', async () => {
  const old = { cancelOp: CANCEL_OPS.refsLeft };
  const { page, context } = await openStorage({ move: CANCEL_MOVES.cancelled, old });
  const line = page.getByTestId('move-cancelled');
  await line.waitFor();
  await page.getByText('12 files it had added there were deleted.', { exact: false }).waitFor();
  assert.match(await text(line), /2 refs of the old copy were put back as they were\./);
  const left = page.getByTestId('move-cancel-refs-left');
  assert.match(await text(left), /3 refs were changed by someone else and left alone\./);
  await context.close();
});

test('refused cancels say core’s fixed text: the new storage holds another site, other work is busy', async () => {
  const old = { cancelError: REFUSALS.foreign };
  const { page, context, side } = await openStorage({ move: CANCELLABLE.stopped, old });
  await runIn(page, 'stopped').waitFor();
  await confirmCancel(page);
  const problem = page.getByTestId('move-action-problem');
  await problem.waitFor();
  assert.equal(await problem.getAttribute('data-code'), 'STORAGE_TARGET_FOREIGN');
  assert.equal(await text(problem), 'The new storage holds another Foliwake site.');
  await runIn(page, 'stopped').waitFor();
  side.cancelError = REFUSALS.busy;
  await confirmCancel(page);
  await page.locator('[data-testid="move-action-problem"][data-code="STORAGE_MOVE_BUSY"]').waitFor();
  assert.match(await text(problem), /Nothing was changed: try again in a minute/);
  assert.equal(side.cancels.length, 2);
  await context.close();
});

test('a cancel that stopped says core’s text; Cancel again asks core once more', async () => {
  const old = { cancelOp: CANCEL_OPS.stopped };
  const { page, context, moves, side } = await openStorage({ move: CANCEL_MOVES.cancelStopped, old });
  const error = page.getByTestId('move-cancel-error');
  await error.waitFor();
  assert.equal(await error.getAttribute('data-code'), 'STORAGE_CANCEL_INTERRUPTED');
  assert.match(await text(error), /The cancel stopped\. Cancelling the storage move stopped unexpectedly/);
  assert.match(await text(page.getByTestId('move-cancelling')), /The move to Cloudflare R2 is not cancelled yet\./);
  await page.getByTestId('move-cancel-again').click();
  await until(() => side.cancels.length === 1, 'one cancel sent');
  await page.getByTestId('move-cancelling').waitFor();
  assert.equal(moves.move.operation, 'op_cancel_2', 'a new cancel operation');
  await until(() => (side.opReads.op_cancel_2 ?? 0) > 0, 'the new cancel is followed');
  await context.close();
});

test('after the switch a failed move offers no Cancel: only Resume', async () => {
  const move = { ...MOVES.failed, serving: 'to', switchedAt: MOVES.done.switchedAt };
  const { page, context } = await openStorage({ move });
  await runIn(page, 'failed').waitFor();
  assert.equal(await page.getByTestId('move-cancel').count(), 0);
  assert.doesNotMatch(await text(run(page)), /Cancel deletes/);
  await context.close();
});

test('done: the old copy panel says where it is and since when, with Move back… and Remove old copy…', async () => {
  const { page, context, bodies } = await openStorage({ summary: 'moved', move: MOVES.done });
  const panel = oldCopy(page);
  await panel.waitFor();
  const shown = await text(panel);
  assert.match(shown, /The old copy is kept/);
  assert.match(
    shown,
    /3,912 files, 2\.4 GB on this server’s disk, folder \/data\/storage\/foliwake-default-learn, as it was today/,
  );
  assert.match(shown, /Moving back also copies anything published since\. Remove the old copy when you no longer/);
  await panel.getByRole('button', { name: 'Move back to this server’s disk…' }).waitFor();
  await panel.getByRole('button', { name: 'Remove old copy…' }).waitFor();
  assert.doesNotMatch(await text(page.getByTestId('storage-summary')), /next update/);
  await assertNoSecret(page, bodies);
  await context.close();
});

test('an organisation admin sees the old copy’s kind and size, and no action on it', async () => {
  const { page, context } = await openStorage({ summary: 'memberMoved' });
  const panel = oldCopy(page);
  await panel.waitFor();
  assert.match(await text(panel), /3,912 files, 2\.4 GB on this server’s disk, as it was/);
  assert.equal(await panel.getByRole('button').count(), 0);
  await context.close();
});

test('a moved-back site: the R2 bucket is the old copy; a key variable not set is said', async () => {
  const { page, context } = await openStorage({ summary: 'movedBack' });
  const panel = oldCopy(page);
  await panel.waitFor();
  assert.match(await text(panel), /on Cloudflare R2, bucket foliwake-learn2, as it was/);
  assert.match(await text(panel.getByTestId('old-copy-keys-missing')), /A key variable of the old copy is not set/);
  await panel.getByRole('button', { name: 'Move back to Cloudflare R2…' }).waitFor();
  await context.close();
});

test('Move back opens at Confirm with the old copy, the pause choice off, and starts a move onto it', async () => {
  const { page, context, moves, side } = await openStorage({ summary: 'moved', move: MOVES.done });
  await page.getByTestId('old-copy-move-back').click();
  const drawer = page.getByRole('dialog', { name: 'Move learn back to this server’s disk' });
  await drawer.getByTestId('move-step-confirm').waitFor();
  await until(() => side.backPlans.length === 1, 'the move back plan is read');
  assert.deepEqual(side.backPlans[0], { site: 'learn', target: { kind: 'previous' } });
  await page.waitForFunction(() => document.activeElement?.id === 'move-confirm-typed');
  const recap = await text(drawer.getByTestId('move-recap'));
  assert.match(recap, /From\s+Cloudflare R2, bucket foliwake-learn2/);
  assert.match(recap, /To\s+This server’s disk, folder \/data\/storage\/foliwake-default-learn/);
  assert.match(recap, /Only what the old copy lacks is copied: anything published since\./);
  const pause = drawer.getByRole('checkbox', { name: 'Pause publishing during the move' });
  assert.equal(await pause.isChecked(), false, 'off by default');
  await drawer.getByRole('button', { name: 'Back', exact: true }).click();
  await drawer.getByTestId('move-plan-back').waitFor();
  assert.match(await text(drawer.getByTestId('move-step-what')), /goes back to this server’s disk: 3,920 files/);
  await drawer.getByTestId('move-continue').click();
  await pause.check();
  await drawer.getByRole('textbox', { name: 'Type learn to confirm' }).fill('learn');
  assert.equal(await text(drawer.getByTestId('move-continue')), 'Move back');
  await drawer.getByTestId('move-continue').click();
  await drawer.waitFor({ state: 'detached' });
  assert.equal(moves.starts.length, 1);
  const start = moves.starts[0];
  assert.deepEqual(start.target, { kind: 'previous' });
  assert.equal(start.pausePublishing, true);
  assert.deepEqual(start.expect, { from: 'fp-r2-learn2' });
  await run(page).waitFor();
  await context.close();
});

test('Move back that core would refuse says why on Confirm and keeps the button closed', async () => {
  const backPlan = { problem: REFUSALS.moving };
  const { page, context, moves, side } = await openStorage({ summary: 'moved', move: MOVES.done });
  side.backPlan = { ...side.backPlan, ...backPlan };
  await page.getByTestId('old-copy-move-back').click();
  const drawer = page.getByRole('dialog', { name: 'Move learn back to this server’s disk' });
  const problem = drawer.getByTestId('move-plan-problem');
  await problem.waitFor();
  assert.equal(await problem.getAttribute('data-code'), 'STORAGE_MOVING');
  await drawer.getByRole('textbox', { name: 'Type learn to confirm' }).fill('learn');
  assert.equal(await drawer.getByTestId('move-continue').getAttribute('aria-disabled'), 'true');
  await drawer.getByRole('button', { name: 'Back', exact: true }).click();
  await drawer.getByRole('button', { name: 'Cancel' }).click();
  await drawer.waitFor({ state: 'detached' });
  assert.equal(moves.starts.length, 0);
  await context.close();
});

test('Remove old copy: what is deleted, the typed ID gates it, the plan’s move is sent, run, result', async () => {
  const { page, context, storage, side } = await openStorage({ summary: 'moved', move: MOVES.done });
  await page.getByTestId('old-copy-remove').click();
  const dialog = page.getByRole('dialog', { name: 'Remove the old copy' });
  const what = dialog.getByTestId('remove-old-copy-what');
  await what.waitFor();
  assert.match(
    await text(what),
    /3,912 files, 2\.4 GB on this server’s disk, folder \/data\/storage\/foliwake-default/,
  );
  assert.match(await text(dialog), /This can’t be undone: learn can no longer move back to it\./);
  assert.match(await text(dialog), /learn keeps using Cloudflare R2; its files are not touched\./);
  await page.waitForFunction(() => document.activeElement?.id === 'remove-old-copy-typed');
  const go = dialog.getByTestId('remove-old-copy-go');
  assert.equal(await go.getAttribute('aria-disabled'), 'true');
  assert.equal(await text(dialog.getByTestId('remove-why-not')), 'Type the site ID first.');
  await dialog.getByRole('textbox', { name: 'Type learn to confirm' }).fill('lear');
  await go.click({ force: true }); // focusable while closed, so its reason is read; a click sends nothing
  assert.deepEqual(side.removals, [], 'nothing sent before the ID matches');
  await dialog.getByRole('textbox', { name: 'Type learn to confirm' }).fill('learn');
  await go.click();
  await dialog.waitFor({ state: 'detached' });
  assert.deepEqual(side.removals, [{ site: 'learn', confirm: 'learn', previous: OLD_COPY.move }]);
  await page.locator('[data-testid="move-old-copy"][data-state="removing"]').waitFor();
  assert.match(await text(oldCopy(page)), /The old copy is being removed/);
  assert.match(await text(oldCopy(page)), /Its files are being deleted\. You can leave this page\./);
  side.removeOp = { ...REMOVE_OPS.done, id: side.removeOp.id };
  storage.summary = 'movedRemoved';
  const removed = page.getByTestId('old-copy-removed');
  await removed.waitFor();
  assert.equal(await text(removed), 'The old copy was removed: 3,912 files deleted from this server’s disk.');
  assert.equal(await oldCopy(page).count(), 0);
  assert.equal(await page.getByRole('button', { name: 'Move storage…' }).isDisabled(), false);
  await context.close();
});

test('a slow summary read that still says removing never replaces the newer one: the removal stays done', async () => {
  const { page, context, storage, side } = await openStorage({ summary: 'moved', move: MOVES.done });
  await page.getByTestId('old-copy-remove').click();
  const dialog = page.getByRole('dialog', { name: 'Remove the old copy' });
  await dialog.getByRole('textbox', { name: 'Type learn to confirm' }).fill('learn');
  side.holdSummary = true;
  await dialog.getByTestId('remove-old-copy-go').click();
  await dialog.waitFor({ state: 'detached' });
  await until(() => typeof side.releaseSummary === 'function', 'the read after the start is held');
  side.removeOp = { ...REMOVE_OPS.done, id: side.removeOp.id };
  storage.summary = 'movedRemoved';
  const removed = page.getByTestId('old-copy-removed');
  await removed.waitFor();
  side.releaseSummary(); // the older read answers last, with the old copy still `removing`
  await page.waitForTimeout(500);
  assert.equal(await oldCopy(page).count(), 0, 'no "being removed" from the older read');
  assert.equal(await removed.count(), 1);
  await context.close();
});

test('Remove old copy refused: by the plan before, and by core at the click, in core’s fixed words', async () => {
  const old = { plan: 'refused' };
  const { page, context, side } = await openStorage({ summary: 'moved', move: MOVES.done, old });
  await page.getByTestId('old-copy-remove').click();
  const dialog = page.getByRole('dialog', { name: 'Remove the old copy' });
  const refused = dialog.getByTestId('remove-old-copy-refused');
  await refused.waitFor();
  assert.equal(await refused.getAttribute('data-code'), 'STORAGE_PREVIOUS_FOREIGN');
  assert.match(await text(refused), /The old copy can’t be removed now\. The old copy's storage does not hold only/);
  await dialog.getByRole('textbox', { name: 'Type learn to confirm' }).fill('learn');
  assert.equal(await dialog.getByTestId('remove-old-copy-go').getAttribute('aria-disabled'), 'true');
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  side.plan = 'plain';
  side.removeError = REFUSALS.moving;
  await page.getByTestId('old-copy-remove').click();
  await dialog.getByRole('textbox', { name: 'Type learn to confirm' }).fill('learn');
  await dialog.getByTestId('remove-old-copy-go').click();
  await dialog.locator('[data-testid="remove-old-copy-refused"][data-code="STORAGE_MOVING"]').waitFor();
  assert.match(await text(dialog), /Nothing was deleted\. A move of this site.s storage is not finished/);
  assert.equal(side.removals.length, 1);
  await context.close();
});

test('a removal under way when the page opens is found and followed; one that stopped is asked for again', async () => {
  const old = { removeOp: REMOVE_OPS.stopped };
  const { page, context, side } = await openStorage({ summary: 'movedRemoving', move: MOVES.done, old });
  const stopped = page.getByTestId('old-copy-remove-stopped');
  await stopped.waitFor();
  assert.match(await text(stopped), /The removal stopped\. Removing the old copy stopped unexpectedly/);
  await stopped.getByRole('button', { name: 'Remove again…' }).click();
  const dialog = page.getByRole('dialog', { name: 'Remove the old copy' });
  await dialog.getByRole('textbox', { name: 'Type learn to confirm' }).fill('learn');
  await dialog.getByTestId('remove-old-copy-go').click();
  await dialog.waitFor({ state: 'detached' });
  assert.equal(side.removals.length, 1);
  await page.getByTestId('old-copy-removing').waitFor();
  await context.close();
});

test('on a phone the old copy, the cancel and the removal fit the screen with 44 px targets', async () => {
  const phone = { width: 390, height: 844 };
  const { page, context } = await openStorage({ summary: 'moved', move: MOVES.done }, phone);
  await oldCopy(page).waitFor();
  for (const id of ['old-copy-move-back', 'old-copy-remove']) {
    assert.ok((await page.getByTestId(id).boundingBox()).height >= 44, `${id}: a 44 px target`);
  }
  await page.getByTestId('old-copy-remove').click();
  await page.getByTestId('remove-old-copy-what').waitFor();
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  assert.ok(overflow <= 0, 'no sideways scroll');
  await context.close();
  const paused = await openStorage({ move: CANCELLABLE.stopped }, phone);
  const cancel = paused.page.getByTestId('move-cancel');
  await cancel.waitFor();
  assert.ok((await cancel.boundingBox()).height >= 44, 'Cancel: a 44 px target');
  await paused.context.close();
});

test('no page errors', () => {
  assert.deepEqual(env.problems, []);
});
