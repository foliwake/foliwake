// The long lists of old operations under History › Activity, in a browser: once against a real `foliwake admin` with a
// history that is due, and the other states against the FIXTURE API. Screenshots go to FOLIWAKE_SCREENSHOT_DIR.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, before, describe, test } from 'node:test';

import { startFixtureServer } from '../../admin-ui/dev/serve-built.js';
import { lookAfterSite } from '../../dist/operations/detail-removal/look-after.js';
import { signInBrowser, startAdmin, waitFor } from '../admin/helpers.js';
import { launchBrowser } from '../helpers/browser.js';
import { DUE, filledSite, holdSite, records, removedIds, withDatabase } from '../operations/detail-apply-site.js';
import { addCore } from '../operations/detail-removal-site.js';

const T = { timeout: 120_000 };
const SHOTS = process.env.FOLIWAKE_SCREENSHOT_DIR;
const DESKTOP = { width: 1280, height: 900 };
const PHONE = { width: 375, height: 812 };

let browser;
let root;
let context;
before(async () => {
  browser = await launchBrowser();
  root = mkdtempSync(path.join(os.tmpdir(), 'foliwake-old-operations-'));
});
after(async () => {
  await browser?.close();
  if (root) rmSync(root, { recursive: true, force: true });
});
afterEach(() => context?.close());

const textOf = async (locator) => (await locator.innerText()).replace(/\s+/g, ' ').trim();

/** The page in both themes and on a phone, when somebody wants to look at it. */
async function shoot(page, name) {
  if (!SHOTS) return;
  for (const [theme, viewport] of [
    ['light', DESKTOP],
    ['dark', DESKTOP],
    ['phone', PHONE],
  ]) {
    await page.emulateMedia({ colorScheme: theme === 'dark' ? 'dark' : 'light' });
    await page.setViewportSize(viewport);
    await page.screenshot({ path: path.join(SHOTS, `${name}-${theme}.png`) });
  }
  await page.emulateMedia({ colorScheme: 'light' });
  await page.setViewportSize(DESKTOP);
}

const partsOf = (page) => ({
  due: page.getByTestId('old-operations-due'),
  setting: page.getByTestId('old-operations-setting'),
  problem: page.getByTestId('old-operations-problem'),
  open: page.getByTestId('old-operations-open'),
  decision: page.getByTestId('old-operations-decision'),
  status: page.getByTestId('old-operations-status'),
  dialog: page.getByTestId('old-operations-dialog'),
});

/** What every yes needs to know, for it also lets the server remove later, when nobody is asked. */
async function assertWarned(page) {
  const { dialog } = partsOf(page);
  const text = await textOf(dialog);
  assert.match(text, /What is removed, now or later, cannot be brought back\. Make a backup first/);
  assert.match(text, /foliwake docker backup/);
  assert.match(text, /by the server’s clock\. Old enough is what ended before .*, more than 90 days earlier\./);
}

const CHOICES = [/^Remove/, 'Keep everything'];

async function assertChoicesOff(dialog) {
  for (const name of CHOICES) assert.equal(await dialog.getByRole('button', { name }).isDisabled(), true, String(name));
}

describe('with a real server', T, () => {
  let admin;
  afterEach(() => admin?.stop());

  /** Signed in as the owner, on Activity of a site that the server has looked at. */
  async function openActivity() {
    const { file, site } = await filledSite(root);
    await lookAfterSite({ site });
    admin = await startAdmin(file);
    context = await browser.newContext({ viewport: DESKTOP });
    const page = await context.newPage();
    await signInBrowser(page, admin);
    await page.goto(`${admin.origin}/#/sites/docs/history/activity`);
    return { page, site, ...partsOf(page) };
  }

  test('the line, the numbers, a yes: the lists go, and the line below says so', async () => {
    const { page, site, due, setting, dialog, open } = await openActivity();
    await due.waitFor();
    const counted = /^When the server last looked, today \d\d:\d\d, it counted \d+ operations with details older than/;
    assert.match(await textOf(due), counted);
    assert.match(await textOf(due), /older than 90 days \(.* MB\)\. Decide…$/);
    assert.equal(await setting.count(), 0);
    await shoot(page, 'due');

    await open.focus();
    await page.keyboard.press('Enter');
    const numbers = page.getByTestId('old-operations-numbers');
    await numbers.waitFor();
    assert.match(await textOf(numbers), /: \d previews, 1 publication and \d syncs\./);
    await assertWarned(page);
    assert.match(await textOf(dialog), /the server goes on by itself.*never when they are younger than 90 days/);
    await shoot(page, 'dialog');

    await dialog.getByRole('button', { name: 'Remove them, and from now on by itself' }).click();
    await dialog.waitFor({ state: 'detached' });
    await page.getByText(/Last removal today \d\d:\d\d: \d operations/).waitFor();
    // The list says it without a reload, and the keyboard is on the line that says what holds.
    await page
      .getByText(/details removed on \d+ \w+ 20\d\d/)
      .first()
      .waitFor();
    assert.equal(await setting.evaluate((element) => element === document.activeElement), true);
    assert.match(await textOf(setting), /^The server removes the details of operations older than 90 days by itself\./);
    assert.equal(await due.count(), 0);
    for (const id of DUE) assert.ok(removedIds(site).includes(id), id);
    assert.deepEqual(records(site).approvals, [['docs', '90']]);
    assert.match(records(site).runs[0].started_by, /^account:/);
    await shoot(page, 'removed');
  });

  test('something changed while the dialog was open: nothing is done, and the new numbers are shown', async () => {
    const { page, site, dialog, open } = await openActivity();
    await open.click();
    await page.getByTestId('old-operations-numbers').waitFor();
    const before_ = await textOf(page.getByTestId('old-operations-numbers'));
    withDatabase(site, (db) => addCore(db, { id: 'co_other', days: 300 }));
    await dialog.getByRole('button', { name: /^Remove them/ }).click();
    const refused = page.getByTestId('old-operations-refused');
    await refused.waitFor();
    await refused.getByText('These are the numbers now.').waitFor();
    assert.match(await textOf(refused), /Something changed.*Nothing was done\./);
    assert.notEqual(await textOf(page.getByTestId('old-operations-numbers')), before_);
    assert.equal(await refused.evaluate((element) => element === document.activeElement), true);
    assert.deepEqual([records(site).approvals, removedIds(site)], [[], []]);
    await shoot(page, 'changed');
  });

  test('keep everything: no question any more, nothing removed, and a way back', async () => {
    const { site, due, setting, dialog, open } = await openActivity();
    await open.click();
    const keep = dialog.getByRole('button', { name: 'Keep everything' });
    await keep.click();
    await dialog.waitFor({ state: 'detached' });
    await open.waitFor(); // once the decision has ended
    assert.equal(await textOf(setting), 'The details of all operations are kept. Change…');
    assert.equal(await due.count(), 0);
    assert.deepEqual([records(site).approvals, removedIds(site)], [[['docs', 'forever']], []]);
    await open.click();
    await dialog.getByTestId('old-operations-standing').waitFor();
    assert.match(
      await textOf(dialog),
      /Approved now: “keep everything”.*It was decided here on .*Your choice replaces it\./,
    );
  });
});

describe('a decision that takes its time, with a real server', T, () => {
  let admin;
  let release;
  afterEach(async () => {
    release?.();
    release = undefined;
    await admin?.stop();
  });

  /** The dialog with the numbers of a site that somebody else uses, so that a decision waits. */
  async function openDialog() {
    const { file, site } = await filledSite(root);
    await lookAfterSite({ site });
    admin = await startAdmin(file);
    context = await browser.newContext({ viewport: DESKTOP });
    const page = await context.newPage();
    await signInBrowser(page, admin);
    await page.goto(`${admin.origin}/#/sites/docs/history/activity`);
    const parts = partsOf(page);
    await parts.open.click();
    await page.getByTestId('old-operations-numbers').waitFor();
    release = holdSite(site);
    return { page, site, remove: parts.dialog.getByRole('button', { name: /^Remove them/ }), ...parts };
  }

  test('closed and reloaded before the approval: the page goes on saying what runs, and how it ends', async () => {
    const { page, site, dialog, remove, status, decision, open, setting } = await openDialog();
    await remove.click();
    await status.getByText(/to remove old details is being carried out.*Nothing is approved yet/).waitFor();
    assert.match(await textOf(status), /You can close this dialog: the server goes on, and closing takes nothing back/);
    await assertChoicesOff(dialog);
    await shoot(page, 'running');
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'detached' });
    await decision.getByText(/Nothing is approved yet/).waitFor();
    await page.reload();
    await decision.getByText(/Nothing is approved yet/).waitFor();
    assert.equal(await open.count(), 0);
    assert.deepEqual([records(site).approvals, removedIds(site)], [[], []]);
    await shoot(page, 'running-closed');
    release();
    await setting.getByText(/Last removal today/).waitFor();
    assert.equal(await decision.count(), 0);
    await page
      .getByText(/details removed on/)
      .first()
      .waitFor();
    for (const id of DUE) assert.ok(removedIds(site).includes(id), id);
  });

  test('an answer that is lost: the dialog finds out what became of it, and offers nothing before', async () => {
    const { page, site, dialog, remove, setting } = await openDialog();
    await page.route('**/operation-details/decision', async (route) => {
      await route.fetch().catch(() => {});
      await route.abort();
    });
    await remove.click();
    await page.waitForTimeout(500);
    await assertChoicesOff(dialog);
    release();
    await dialog.waitFor({ state: 'detached' });
    await setting.getByText(/Last removal today/).waitFor();
    assert.deepEqual(records(site).approvals, [['docs', '90']]);
  });

  test('a choice that never arrived: nobody claims an outcome, and the numbers come again', async () => {
    const { page, site, dialog, remove } = await openDialog();
    release();
    await page.route('**/operation-details/decision', (route) => route.abort());
    await remove.click();
    const refused = page.getByTestId('old-operations-refused');
    await refused.getByText(/not known whether this decision was carried out.*These are the numbers now/).waitFor();
    assert.equal(await dialog.getByRole('button', { name: 'Keep everything' }).isDisabled(), false);
    assert.deepEqual(records(site).approvals, []);
  });

  for (const [what, status, code, message] of [
    ['the right is lost with the answer', 403, 'INSTALLATION_REQUIRED', 'No authority.'],
    ['the site cannot be resolved any more', 422, 'SITE_UNRESOLVED', 'Not resolved.'],
  ]) {
    test(`${what}: the page says that the outcome cannot be read, and asks no more`, async () => {
      const { page, site, dialog, remove, decision } = await openDialog();
      let asked = 0;
      await page.route(/operation-details/, async (route) => {
        if (route.request().url().endsWith('/decision')) return route.abort();
        asked += 1;
        return route.fulfill({ status, json: { error: { code, message } } });
      });
      await remove.click();
      const refused = page.getByTestId('old-operations-refused');
      await refused.getByText(`cannot be read any more: ${message}`).waitFor();
      await assertChoicesOff(dialog);
      await page.keyboard.press('Escape');
      await dialog.waitFor({ state: 'detached' });
      await decision.getByText(/cannot be read any more/).waitFor();
      await page.waitForTimeout(500);
      const askedThen = asked;
      await page.waitForTimeout(4500); // more than two of its turns
      assert.equal(asked, askedThen);
      assert.deepEqual(records(site).approvals, []);
    });
  }

  /** A choice was refused, and the answer to the next one was lost; the server knows of the first only. */
  async function refusedThenLost() {
    const parts = await openDialog();
    const { page, site, remove } = parts;
    release();
    withDatabase(site, (db) => addCore(db, { id: 'co_other', days: 300 }));
    await remove.click();
    const refused = page.getByTestId('old-operations-refused');
    await refused.getByText(/Something changed.*These are the numbers now/).waitFor();
    await page.route('**/operation-details/decision', (route) => route.abort());
    await remove.click();
    return { ...parts, refused };
  }

  async function assertNeverRefused({ page, site, decision }, text) {
    await decision.getByText(text).waitFor();
    for (let i = 0; i < 10; i++) {
      assert.doesNotMatch(await textOf(decision), /Nothing was done/);
      await page.waitForTimeout(50); // also after the state was read again
    }
    assert.match(await textOf(decision), text);
    assert.deepEqual(records(site).approvals, []);
  }
  const UNKNOWN = /It is not known whether this decision was carried out/;

  test('a refusal, then a lost answer, the numbers read again and closed: the outcome is still not known', async () => {
    const parts = await refusedThenLost();
    const { page, dialog, refused, open } = parts;
    const numbers = page.getByTestId('old-operations-numbers');
    await refused.getByText(UNKNOWN).waitFor();
    await numbers.waitFor();
    await page.keyboard.press('Escape');
    await assertNeverRefused(parts, UNKNOWN);
    await open.click(); // as the page advises
    await numbers.waitFor();
    assert.equal(await refused.count(), 0);
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'detached' });
    await assertNeverRefused(parts, UNKNOWN);
  });

  test('a refusal, then a lost answer, while the server is still asked, also closed: no word of the refusal', async () => {
    const parts = await refusedThenLost();
    let isAnswering = false;
    await parts.page.route('**/operation-details/decisions/**', (route) =>
      isAnswering ? route.continue() : route.abort(),
    );
    await parts.refused.waitFor({ state: 'detached' }); // it was of the choice before
    await parts.page.keyboard.press('Escape');
    await parts.dialog.waitFor({ state: 'detached' });
    await assertNeverRefused(parts, /Asking it what became of the choice/);
    assert.equal(await parts.open.count(), 0);
    isAnswering = true;
    await assertNeverRefused(parts, UNKNOWN);
  });

  test('two dialogs that were opened before either decides: the second says so before anybody presses', async () => {
    const { page, dialog } = await openDialog();
    release();
    const other = await context.newPage();
    await other.goto(page.url());
    const second = partsOf(other);
    await second.open.click();
    await other.getByTestId('old-operations-numbers').waitFor();
    await dialog.getByRole('button', { name: 'Keep everything' }).click();
    await dialog.waitFor({ state: 'detached' });
    await other.evaluate(() => window.dispatchEvent(new Event('focus'))); // somebody comes back to the page
    await other
      .getByTestId('old-operations-refused')
      .getByText(/changed while this dialog was open.*These are the numbers now/)
      .waitFor();
    assert.match(await textOf(second.dialog), /Approved now: “keep everything”/);
    await other.keyboard.press('Escape');
    await second.setting.getByText(/The details of all operations are kept/).waitFor();
  });

  test('a decision from elsewhere: both choices are off in a dialog that is opened then', async () => {
    const { page, dialog, remove, status, decision } = await openDialog();
    const other = await context.newPage();
    await other.goto(page.url());
    const second = partsOf(other);
    await second.open.waitFor();
    await remove.click();
    await status.getByText(/is being carried out/).waitFor();
    await second.open.click();
    await second.status.getByText(/is being carried out/).waitFor();
    await assertChoicesOff(second.dialog);
    release();
    await other.getByTestId('old-operations-numbers').waitFor();
    assert.match(await textOf(second.dialog), /No operation has lists that would go now/);
    await dialog.waitFor({ state: 'detached' });
    assert.equal(await decision.count(), 0);
  });
});

describe('other states', T, () => {
  const QUIET = {
    keepDays: { value: 90, from: 'default' },
    approval: null,
    lastCleaning: null,
    due: null,
    startsAt: null,
    problem: null,
    decision: null,
    basis: 'same',
  };
  const AT = '2026-01-20T09:31:00.000Z';
  const APPROVED = { keepDays: 90, by: 'user:owner', at: AT };
  const amount = (operations, bytes = 0) => ({ operations, bytes });
  const dueWith = (count) => ({ ...count, at: AT, keepDays: 90, obstacle: null });
  const REPORT = {
    keepDays: { value: 90 },
    cutOff: '2026-10-02T12:00:00.000Z',
    approval: null,
    removable: { previews: amount(0), publications: amount(0), syncs: amount(0) },
    blocked: null,
    scannedAt: '2026-12-31T12:00:00.000Z',
  };
  const answerNumbers = (page, report, more = {}) =>
    page.route('**/operation-details/numbers', (route) =>
      route.fulfill({
        json: { id: 'a', basis: 'same', isOwnDatabase: true, ...more, report: { ...REPORT, ...report } },
      }),
    );
  let server;
  before(async () => {
    server = await startFixtureServer({ delayMs: 0 });
  });
  after(() => server?.close());

  async function openWith(view, { login = server.loginUrl, viewport = DESKTOP } = {}) {
    context = await browser.newContext({ viewport });
    const page = await context.newPage();
    const asked = [];
    await page.route('**/operation-details', (route) => {
      asked.push(route.request().url());
      return route.fulfill({ json: { ...QUIET, ...view } });
    });
    await page.goto(login);
    await page.getByTestId('account-button').waitFor();
    await page.goto(`${server.origin}/#/sites/learn/history/activity`);
    return { page, asked, ...partsOf(page) };
  }

  test('nothing to decide: the screen has nothing new', async () => {
    const { page, asked, due, setting, problem } = await openWith({});
    while (asked.length === 0) await page.waitForTimeout(10);
    await page.waitForTimeout(100);
    assert.deepEqual([await due.count(), await setting.count(), await problem.count()], [0, 0, 0]);
  });

  test('an organisation admin sees nothing of it, and nothing is asked', async () => {
    const view = { due: dueWith(amount(3, 5e6)) };
    const { page, asked, due } = await openWith(view, { login: server.orgAdminLoginUrl });
    await page.waitForTimeout(300);
    assert.deepEqual([asked, await due.count()], [[], 0]);
  });

  test('a damaged record is said, without a button that cannot help', async () => {
    const reason = 'its record cannot be read (result)';
    const problem = { kind: 'unclear', since: null, seenAt: null, operation: 'co_1', reason, finish: null };
    const shown = await openWith({ problem });
    await shown.problem.waitFor();
    const expected = `The details of old operations cannot be removed now: operation co_1: ${reason}.`;
    assert.equal(await textOf(shown.problem), expected);
    await shoot(shown.page, 'damaged');
  });

  test('work that stopped a week ago can be finished here', async () => {
    const reason = 'publish is not finished (running)';
    const finish = { kind: 'operation', id: 'co_1' };
    const problem = { kind: 'waiting', since: AT, seenAt: AT, operation: 'co_1', reason, finish };
    const shown = await openWith({ problem });
    await shown.problem.getByRole('button', { name: 'Finish it' }).waitFor();
    assert.match(await textOf(shown.problem), /since 20 Jan( 2026)? \d\d:\d\d: operation co_1: publish is/);
    await shoot(shown.page, 'waiting');
  });

  test('a removal that runs is read again until it ends', async () => {
    const running = { choice: 'remove', since: AT, step: 'approved', end: null };
    const view = { approval: APPROVED, decision: running };
    const { decision, open } = await openWith(view);
    await decision.getByText('Removing now…').waitFor();
    assert.equal(await open.count(), 0);
    view.decision = { ...running, step: 'ended', end: { isApproved: true, text: null } };
    await open.waitFor();
    assert.equal(await decision.count(), 0);
  });

  test('a removal that ended early says why, and promises nothing after "keep everything"', async () => {
    const counts = { previews: 3, publications: 0, syncs: 2, bytes: 5e6 };
    const lastCleaning = { id: 'oc_1', batches: 2, ...counts, startedAt: AT, ended: 'approval-changed', endedAt: AT };
    const { page, setting } = await openWith({ approval: { ...APPROVED, keepDays: 'forever' }, lastCleaning });
    await setting.waitFor();
    const text = await textOf(setting);
    assert.match(text, /are kept\. Last removal .*5 operations \(5\.0 MB\); it ended early, for somebody decided/);
    assert.doesNotMatch(text, /later/);
    await shoot(page, 'ended-early');
  });

  test('an open page asks again after a minute, and a page that nobody sees does not', async () => {
    const view = {};
    context = await browser.newContext({ viewport: DESKTOP });
    const page = await context.newPage();
    await page.clock.install();
    let asked = 0;
    await page.route('**/operation-details', (route) => {
      asked += 1;
      return route.fulfill({ json: { ...QUIET, ...view } });
    });
    await page.goto(server.loginUrl);
    await page.getByTestId('account-button').waitFor();
    await page.goto(`${server.origin}/#/sites/learn/history/activity`);
    await waitFor(() => asked > 0, 'the first reading');
    await page.waitForTimeout(200);
    view.approval = { ...APPROVED, keepDays: 'forever' };
    await page.clock.runFor(61_000);
    await page.getByText(/The details of all operations are kept/).waitFor();
    await page.evaluate(() => Object.defineProperty(document, 'visibilityState', { get: () => 'hidden' }));
    const askedThen = asked;
    await page.clock.runFor(180_000);
    assert.equal(asked, askedThen);
  });

  test('nothing is due: the dialog warns all the same, for a yes lets lists go later', async () => {
    const { page, dialog, open } = await openWith({ approval: APPROVED });
    await answerNumbers(page, { approval: { ...APPROVED, by: 'account:acc_1' } });
    await open.click();
    await dialog.getByRole('button', { name: 'Remove by itself from now on' }).waitFor();
    await assertWarned(page);
    assert.match(await textOf(dialog), /No operation has lists that would go now.*keep theirs at any age/);
    assert.match(await textOf(dialog), /nothing goes now, but the server goes on by itself/);
    await shoot(page, 'nothing-due');
  });

  test('a database that may be another site’s: neither choice', async () => {
    const { page, dialog, open } = await openWith({ due: dueWith(amount(3, 5e6)) });
    const blocked = { first: [{ operation: 'co_1', detail: 'it belongs to the site "other"' }] };
    await answerNumbers(page, { blocked }, { isOwnDatabase: false });
    await open.click();
    await dialog.getByText(/^Nothing can be decided here: operation co_1/).waitFor();
    assert.doesNotMatch(await textOf(dialog), /If you say yes/);
    await assertChoicesOff(dialog);
  });

  test('dark mode: the dialog and its words are of the dark theme', async () => {
    const { page, dialog, open } = await openWith({ due: dueWith(amount(3, 5e6)) });
    await answerNumbers(page, {});
    await open.click();
    await dialog.getByTestId('old-operations-numbers').waitFor();
    const brightness = () =>
      dialog.evaluate((element) => {
        const draw = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
        const lightOf = (color) => {
          draw.fillStyle = color;
          draw.fillRect(0, 0, 1, 1);
          return (
            draw
              .getImageData(0, 0, 1, 1)
              .data.slice(0, 3)
              .reduce((sum, value) => sum + value, 0) / 3
          );
        };
        const { backgroundColor, color } = getComputedStyle(element);
        return { paper: lightOf(backgroundColor), ink: lightOf(color) };
      });
    for (const [colorScheme, isDark] of [
      ['light', false],
      ['dark', true],
    ]) {
      await page.emulateMedia({ colorScheme });
      const isShown = async () => (await brightness()).paper < 128 === isDark;
      await waitFor(isShown, `the ${colorScheme} theme is shown`);
      const { paper, ink } = await brightness();
      assert.equal(paper < ink, isDark, `${colorScheme}: ${paper} and ${ink}`);
      assert.ok(Math.abs(paper - ink) > 120, `${colorScheme}: ${paper} and ${ink}`);
    }
  });

  test('on a phone nothing pushes the page wide, also in the dialog', async () => {
    const report = {
      approval: { ...APPROVED, by: 'account:acc_1' },
      removable: { previews: amount(120, 1e8), publications: amount(20, 1e6), syncs: amount(70, 8e7) },
      blocked: { first: [{ operation: `co_${'0'.repeat(48)}`, detail: 'publish is not finished (running)' }] },
    };
    const shown = await openWith({ due: dueWith(amount(210, 1.81e8)) }, { viewport: PHONE });
    await answerNumbers(shown.page, report);
    await shown.open.click();
    await shown.page.getByTestId('old-operations-blocked').waitFor();
    assert.doesNotMatch(await textOf(shown.dialog), /If you say yes|go now/);
    const [scroll, width] = await shown.dialog.evaluate((element) => [element.scrollWidth, element.clientWidth]);
    assert.ok(scroll <= width, `${scroll} in ${width}`);
    assert.equal(await shown.page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false);
    assert.equal(await shown.dialog.getByRole('button', { name: /^Remove them/ }).isDisabled(), true);
    if (SHOTS) await shown.page.screenshot({ path: path.join(SHOTS, 'blocked-dialog-phone.png') });
    await shown.page.keyboard.press('Escape');
    await shown.dialog.waitFor({ state: 'detached' });
    assert.equal(await shown.open.evaluate((element) => element === document.activeElement), true);
  });
});
