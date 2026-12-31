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
import { signInBrowser, startAdmin } from '../admin/helpers.js';
import { launchBrowser } from '../helpers/browser.js';
import { DUE, filledSite, records, removedIds, withDatabase } from '../operations/detail-apply-site.js';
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
  dialog: page.getByTestId('old-operations-dialog'),
});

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
    assert.match(await textOf(due), /^Details of \d+ operations older than 90 days can go \(.* MB\)\. Decide…$/);
    assert.equal(await setting.count(), 0);
    await shoot(page, 'due');

    await open.focus();
    await page.keyboard.press('Enter');
    const numbers = page.getByTestId('old-operations-numbers');
    await numbers.waitFor();
    assert.match(await textOf(numbers), /: \d previews, 1 publication and \d syncs\./);
    assert.match(await textOf(dialog), /This cannot be undone\. Make a backup first.*foliwake docker backup/);
    assert.match(await textOf(dialog), /the server also goes on by itself.*never when they are younger than 90 days/);
    await shoot(page, 'dialog');

    await dialog.getByRole('button', { name: 'Remove them, and from now on by itself' }).click();
    await dialog.waitFor({ state: 'detached' });
    await page.getByText(/Last removal today \d\d:\d\d: \d operations/).waitFor();
    assert.match(await textOf(setting), /^The server removes the details of operations older than 90 days by itself\./);
    assert.equal(await due.count(), 0);
    for (const id of DUE) assert.ok(removedIds(site).includes(id), id);
    assert.deepEqual(records(site).approvals, [['docs', '90']]);
    assert.match(records(site).runs[0].started_by, /^account:/);
    await page.reload();
    await page
      .getByText(/details removed on \d+ \w+ 20\d\d/)
      .first()
      .waitFor();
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
    assert.match(await textOf(refused), /Something changed.*Nothing was done\. These are the numbers now\./);
    assert.notEqual(await textOf(page.getByTestId('old-operations-numbers')), before_);
    assert.deepEqual([records(site).approvals, removedIds(site)], [[], []]);
    await shoot(page, 'changed');
  });

  test('keep everything: no question any more, nothing removed, and a way back', async () => {
    const { site, due, setting, dialog, open } = await openActivity();
    await open.click();
    const keep = dialog.getByRole('button', { name: 'Keep everything' });
    await keep.click();
    await dialog.waitFor({ state: 'detached' });
    await setting.waitFor();
    assert.equal(await textOf(setting), 'The details of all operations are kept. Change…');
    assert.equal(await due.count(), 0);
    assert.deepEqual([records(site).approvals, removedIds(site)], [[['docs', 'forever']], []]);
    await open.click();
    await dialog.getByTestId('old-operations-standing').waitFor();
    assert.match(await textOf(dialog), /What holds now: keep everything, decided here on .*Your choice replaces it\./);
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
    isRemoving: false,
  };
  const APPROVED = { keepDays: 90, by: 'user:owner', at: '2026-01-20T09:31:00.000Z' };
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
    const view = { due: { operations: 3, bytes: 5e6 } };
    const { page, asked, due } = await openWith(view, { login: server.orgAdminLoginUrl });
    await page.waitForTimeout(300);
    assert.deepEqual([asked, await due.count()], [[], 0]);
  });

  test('a damaged record is said, without a button that cannot help', async () => {
    const reason = 'its record cannot be read (result)';
    const problem = { kind: 'unclear', since: null, operation: 'co_1', reason, finish: null };
    const shown = await openWith({ problem });
    await shown.problem.waitFor();
    const expected = `The details of old operations cannot be removed now: operation co_1: ${reason}.`;
    assert.equal(await textOf(shown.problem), expected);
    await shoot(shown.page, 'damaged');
  });

  test('work that stopped a week ago can be finished here', async () => {
    const reason = 'publish is not finished (running)';
    const finish = { kind: 'operation', id: 'co_1' };
    const problem = { kind: 'waiting', since: '2026-01-20T09:31:00.000Z', operation: 'co_1', reason, finish };
    const shown = await openWith({ problem });
    await shown.problem.getByRole('button', { name: 'Finish it' }).waitFor();
    assert.match(await textOf(shown.problem), /since 20 Jan( 2026)? \d\d:\d\d: operation co_1: publish is/);
    await shoot(shown.page, 'waiting');
  });

  test('a removal that runs is read again until it ends', async () => {
    const view = { approval: APPROVED, isRemoving: true };
    const { setting, open } = await openWith(view);
    await setting.getByText('Removing now…').waitFor();
    assert.equal(await open.count(), 0);
    view.isRemoving = false;
    await open.waitFor();
    assert.equal(await setting.getByText('Removing now…').count(), 0);
  });

  test('on a phone nothing pushes the page wide, also in the dialog', async () => {
    const amount = (operations, bytes) => ({ operations, bytes });
    const report = {
      keepDays: { value: 90 },
      cutOff: '2026-10-02T12:00:00.000Z',
      approval: { ...APPROVED, by: 'account:acc_1' },
      removable: { previews: amount(120, 1e8), publications: amount(20, 1e6), syncs: amount(70, 8e7) },
      blocked: { first: [{ operation: `co_${'0'.repeat(48)}`, detail: 'publish is not finished (running)' }] },
      scannedAt: '2026-12-31T12:00:00.000Z',
    };
    const shown = await openWith({ due: amount(210, 1.81e8) }, { viewport: PHONE });
    await shown.page.route('**/operation-details/numbers', (route) => route.fulfill({ json: { seen: 'a', report } }));
    await shown.open.click();
    await shown.page.getByTestId('old-operations-blocked').waitFor();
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
