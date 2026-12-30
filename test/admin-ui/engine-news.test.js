// What the dashboard says of a newer engine, in a browser against the FIXTURE API: the quiet line, the warning, the
// advice for each kind of image, and the account menu. Nothing here asks GitHub.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, afterEach, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { launchBrowser } from '../helpers/browser.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const NOTES = 'https://github.com/foliwake/foliwake/releases/tag/v';
const releaseOf = (number, date = '2027-01-12') => ({ number, date, notes: `${NOTES}${number}` });
const UPDATE = { kind: 'update', command: 'foliwake docker update main-site' };
const LINE = { kind: 'line', line: '9.8', command: UPDATE.command };
const CHECKED = { state: 'checked', at: '2027-01-20T09:31:00.000Z' };
const noticeWith = (more = {}) => ({
  newest: releaseOf('9.9.0'),
  breaking: 'no',
  security: null,
  advice: UPDATE,
  asOf: '2027-01-20T09:31:00.000Z',
  ...more,
});

let outDir;
let server;
let browser;
let context;
let answer;

before(async () => {
  outDir = await mkdtemp(path.join(tmpdir(), 'foliwake-engine-news-'));
  const { build } = await import('vite');
  const config = path.join(ROOT, 'admin-ui/vite.config.ts');
  await build({ configFile: config, logLevel: 'warn', build: { outDir, emptyOutDir: true } });
  const { startFixtureServer } = await import('../../admin-ui/dev/serve-built.js');
  server = await startFixtureServer({ dir: outDir, delayMs: 0 });
  browser = await launchBrowser();
});
after(async () => {
  await browser?.close();
  await server?.close();
  if (outDir) await rm(outDir, { recursive: true, force: true });
});
afterEach(() => context?.close());

/** A signed-in dashboard whose server gives `answer` at each reading. */
async function open(notice, { check = CHECKED, login = server.loginUrl } = {}) {
  answer = { check, notice };
  context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  const asked = [];
  await page.route('**/api/engine-updates', async (route) => {
    asked.push(route.request().url());
    const now = answer;
    if (now.afterMs) await new Promise((resolve) => setTimeout(resolve, now.afterMs));
    return route.fulfill({ status: now.status ?? 200, json: now.body ?? now });
  });
  await page.goto(login);
  await page.getByTestId('account-button').waitFor();
  return { page, asked, line: page.getByTestId('engine-news'), warning: page.getByTestId('engine-security') };
}

const textOf = async (locator) => (await locator.innerText()).replace(/\s+/g, ' ').trim();

const unfold = (line) => line.getByText('About this server').click();

test('nothing new: no line and no warning', async () => {
  const { page, line, warning } = await open(null);
  await page.waitForTimeout(200);
  assert.deepEqual([await line.count(), await warning.count()], [0, 0]);
});

test('a newer engine: one line with its date, the notes and the command', async () => {
  const { page, line, warning } = await open(noticeWith({ breaking: 'yes' }));
  await line.waitFor();
  const news = 'Engine 9.9.0 (12 January 2027) is available, with breaking changes: read the notes.';
  assert.equal(await textOf(line), `${news} About this server`, 'the advice is folded');
  const notes = line.getByRole('link', { name: 'read the notes' });
  assert.equal(await notes.getAttribute('href'), `${NOTES}9.9.0`);
  await unfold(line);
  assert.match(await textOf(line), /makes a backup first, without external buckets\. foliwake docker update main-site/);
  assert.equal(await warning.count(), 0);
  // It tells, and does nothing: the only button copies the command.
  assert.deepEqual(await line.getByRole('button').allInnerTexts(), ['Copy']);
});

test('on a phone: in the menu, by keyboard, with a long name that does not push the sheet wide', async () => {
  const command = `foliwake docker update ${'a'.repeat(40)}`;
  const { page, line } = await open(noticeWith({ advice: { kind: 'update', command } }));
  await line.waitFor();
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: server.origin });
  await page.setViewportSize({ width: 375, height: 700 });
  await line.waitFor({ state: 'hidden' });
  await page.getByTestId('menu-button').click();
  await line.getByText('About this server').focus();
  await page.keyboard.press('Enter');
  await page.keyboard.press('Tab');
  assert.equal(await page.evaluate(() => document.activeElement.textContent), 'Copy');
  await page.keyboard.press('Enter');
  await line.getByText('Copied').waitFor();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), command);
  const isWide = await page.locator('#rail').evaluate((rail) => rail.scrollWidth > rail.clientWidth);
  assert.equal(isWide, false);
  await page.keyboard.press('Escape');
  await line.waitFor({ state: 'hidden' });
  assert.equal(await page.evaluate(() => document.activeElement.dataset.testid), 'menu-button');
});

test('the advice fits the image', async () => {
  const newest = (hasSecurity) => ({ ...LINE, newest: { number: '9.8.7', hasSecurity } });
  const cases = [
    [
      newest(true),
      /follows 9\.8\. Its newest known release is 9\.8\.7\. .*that 9\.8 names at that moment.*Another line is a decision/,
      true,
    ],
    [{ ...LINE, newest: null }, /follows 9\.8\. No newer release of 9\.8 is known\. Another line is a decision/, false],
    [{ kind: 'main' }, /follows main, the development\. Its build does not contain this release/, false],
    [{ kind: 'pinned', to: '9.8.6' }, /is pinned to 9\.8\.6/, false],
  ];
  for (const [advice, expected, hasCommand] of cases) {
    const { line } = await open(noticeWith({ advice }));
    await unfold(line);
    assert.match(await textOf(line), expected);
    assert.equal((await line.getByRole('button').count()) === 1, hasCommand, advice.kind);
    await context.close();
  }
});

test('an image that cannot be compared: that a release exists, and no more', async () => {
  const { line } = await open(noticeWith({ breaking: 'unknown', advice: { kind: 'unknown' } }));
  await line.waitFor();
  await unfold(line);
  const expected =
    'There is an engine release 9.9.0 (12 January 2027): read the notes. About this server ' +
    'Foliwake cannot tell whether this server has it.';
  assert.equal(await textOf(line), expected);
});

test('a missed security release: a warning above every screen until the server has it, no second line', async () => {
  const security = releaseOf('9.8.7', '2027-01-05');
  const { page, line, warning } = await open(noticeWith({ security, breaking: 'unknown' }));
  await warning.waitFor();
  const text = await textOf(warning);
  assert.match(
    text,
    /does not contain 9\.8\.7 \(5 January 2027\)\. The newest known release is 9\.9\.0 \(12 January 2027\)/,
  );
  assert.match(text, /; the releases before it may have breaking changes\./);
  assert.equal(await warning.getByRole('link').count(), 2, 'the notes of both');
  assert.equal(await line.count(), 0);
  await page.evaluate(() => (window.location.hash = '#/installation/sites'));
  await page.getByRole('heading', { level: 1, name: 'Sites' }).waitFor();
  assert.equal(await warning.isVisible(), true);

  // The server was updated: opening the account menu reads the news again.
  answer = { check: { state: 'waiting' }, notice: null };
  await page.getByTestId('account-button').click();
  await warning.waitFor({ state: 'detached' });
});

const openMenu = (page) => page.getByTestId('account-button').click();

test('a reading that fails keeps the warning and says how old it is; the next good one replaces it', async () => {
  const { page, warning } = await open(noticeWith({ security: releaseOf('9.9.0') }));
  await warning.waitFor();
  for (const failure of [{ status: 502 }, { status: 200, body: {} }]) {
    answer = failure;
    await openMenu(page);
    await warning
      .getByTestId('engine-news-age')
      .filter({ hasText: /^As of .*; the server does not answer now\.$/ })
      .waitFor();
    await openMenu(page);
  }
  answer = { check: CHECKED, notice: null };
  await openMenu(page);
  await warning.waitFor({ state: 'detached' });
});

test('a sign-in that ended takes the news away and leaves the screen as it is', async () => {
  const { page, warning } = await open(noticeWith({ security: releaseOf('9.9.0') }));
  await warning.waitFor();
  await page.getByPlaceholder('Find a page').fill('typed and not saved');
  answer = { status: 401, body: { error: { code: 'UNAUTHENTICATED', message: 'Sign in first.' } } };
  await openMenu(page);
  await warning.waitFor({ state: 'detached' });
  assert.equal(await page.getByPlaceholder('Find a page').inputValue(), 'typed and not saved');
});

test('an answer that comes late does not replace a newer one', async () => {
  const { page, asked, warning } = await open(null);
  await page.waitForTimeout(100);
  answer = { afterMs: 600, body: { check: CHECKED, notice: null } };
  await openMenu(page);
  while (asked.length < 2) await page.waitForTimeout(10);
  await openMenu(page);
  answer = { check: CHECKED, notice: noticeWith({ security: releaseOf('9.9.0') }) };
  await openMenu(page);
  await warning.waitFor();
  await page.waitForTimeout(800);
  assert.equal(await warning.isVisible(), true);
});

test('news of a server whose checks fail has its age; news that was forgotten leaves a line', async () => {
  const failed = { state: 'failed', since: CHECKED.at, isOutdated: false };
  const { line } = await open(noticeWith(), { check: failed });
  await line.waitFor();
  assert.match(await textOf(line), /As of .*; the checks since then have failed\./);
  await context.close();
  const { page } = await open(null, { check: { ...failed, isOutdated: true } });
  const outdated = page.getByTestId('engine-news-outdated');
  await outdated.waitFor();
  assert.match(await textOf(outdated), /has failed since .*\. Security releases may be missing here\.$/);
});

test('a line without the fix is said to have none', async () => {
  const advice = { ...LINE, newest: { number: '9.8.7', hasSecurity: false } };
  const { warning } = await open(noticeWith({ security: releaseOf('9.9.0'), advice }));
  await warning.waitFor();
  assert.match(await textOf(warning), /No release of 9\.8 with the security fix is known\./);
  assert.equal(await warning.getByRole('link').count(), 1);
});

test('the account menu says whether and when the server looked', async () => {
  const cases = [
    [{ state: 'off' }, /^Check for newer engines: off$/],
    [{ state: 'waiting' }, /^Check for newer engines: not yet$/],
    [CHECKED, /^Checked for newer engines: .*\d\d:\d\d$/],
    [
      { state: 'failed', since: CHECKED.at, isOutdated: false },
      /^The check for newer engines has failed since .*\d\d:\d\d$/,
    ],
  ];
  for (const [check, expected] of cases) {
    const { page } = await open(null, { check });
    await page.getByTestId('account-button').click();
    assert.match(await page.getByTestId('engine-check').innerText(), expected);
    await context.close();
  }
  const { page } = await open(null, { check: { state: 'none' } });
  await page.getByTestId('account-button').click();
  await page.getByTestId('engine-version').waitFor();
  assert.equal(await page.getByTestId('engine-check').count(), 0);
});

test('an account without authority over the installation is told nothing, and does not ask', async () => {
  const { page, asked, line, warning } = await open(noticeWith({ security: releaseOf('9.9.0') }), {
    login: server.orgAdminLoginUrl,
  });
  await page.getByTestId('account-button').click();
  await page.getByTestId('engine-version').waitFor();
  assert.deepEqual([asked.length, await line.count(), await warning.count()], [0, 0, 0]);
  assert.equal(await page.getByTestId('engine-check').count(), 0);
});
