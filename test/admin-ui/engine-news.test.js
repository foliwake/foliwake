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
const AS_OF = '2026-01-20T09:31:00.000Z';
const KNOWN = { state: 'known', asOf: AS_OF };
const AGE = 'As of 20 Jan( 2026)? \\d\\d:\\d\\d\\.';
const noticeWith = (more = {}) => ({
  newest: releaseOf('9.9.0'),
  breaking: 'no',
  security: null,
  advice: UPDATE,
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
async function open(notice, { status = KNOWN, login = server.loginUrl, now = null } = {}) {
  answer = { status, notice };
  context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  if (now) await page.clock.setFixedTime(now);
  const asked = [];
  await page.route('**/api/engine-updates', async (route) => {
    asked.push(route.request().url());
    const now = answer;
    if (now.afterMs) await new Promise((resolve) => setTimeout(resolve, now.afterMs));
    if (typeof now.status !== 'number') return route.fulfill({ json: now.body ?? now });
    return route.fulfill({ status: now.status, contentType: 'application/json', body: now.text ?? '' });
  });
  await page.goto(login);
  await page.getByTestId('account-button').waitFor();
  return { page, asked, line: page.getByTestId('engine-news'), warning: page.getByTestId('engine-security') };
}

const textOf = async (locator) => (await locator.innerText()).replace(/\s+/g, ' ').trim();

const unfold = (line) => line.getByText('About this server').click();

test('without news the line still says what is known, and since when', async () => {
  const cases = [
    [KNOWN, /^No newer engine release as of 20 Jan( 2026)? \d\d:\d\d\.$/],
    [{ state: 'unknown', since: AS_OF }, /^Nothing known of newer engines since 20 Jan( 2026)? \d\d:\d\d\.$/],
    [{ state: 'unknown', since: null }, /^Nothing known of newer engines yet\.$/],
    [{ state: 'off' }, /^The check for newer engines is off\.$/],
  ];
  for (const [status, expected] of cases) {
    const { line, warning } = await open(null, { status });
    await line.waitFor();
    assert.match(await textOf(line), expected);
    assert.equal(await warning.count(), 0);
    await context.close();
  }
  const { page, asked, line } = await open(null, { status: { state: 'none' } });
  while (asked.length === 0) await page.waitForTimeout(10);
  await page.waitForTimeout(100);
  assert.equal(await line.count(), 0, 'a process that never checks says nothing');
});

test('a newer engine: one line with its date, the notes and the command', async () => {
  const { page, line, warning } = await open(noticeWith({ breaking: 'yes' }));
  await line.waitFor();
  const news = 'Engine 9\\.9\\.0 \\(12 January 2027\\) is available, with breaking changes: read the notes\\.';
  assert.match(await textOf(line), new RegExp(`^${news} ${AGE} About this server$`), 'the advice is folded');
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
      /follows 9\.8\. Its newest known release is 9\.8\.7\. .*that 9\.8 names at that moment.*Another line/,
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
  const text = await textOf(line);
  assert.match(text, /^There is an engine release 9\.9\.0 \(12 January 2027\): read the notes\. As of /);
  assert.match(text, /About this server Foliwake cannot tell whether this server has it\.$/);
});

test('a missed security release: a warning above every screen until the server has it', async () => {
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
  assert.match(text, new RegExp(AGE));
  assert.equal(await line.count(), 1);
  await page.evaluate(() => (window.location.hash = '#/installation/sites'));
  await page.getByRole('heading', { level: 1, name: 'Sites' }).waitFor();
  assert.equal(await warning.isVisible(), true);

  // The server was updated: opening the account menu reads the news again.
  answer = { status: KNOWN, notice: null };
  await page.getByTestId('account-button').click();
  await warning.waitFor({ state: 'detached' });
});

const openMenu = (page) => page.getByTestId('account-button').click();

/** Waits until the dashboard has asked `count` times and has had time to show what came. */
async function readings(page, asked, count) {
  while (asked.length < count) await page.waitForTimeout(10);
  await page.waitForTimeout(100);
}

test('a first reading that fails says so, until a good one', async () => {
  const { page, line, warning } = await open(null, { status: 502 });
  await line.waitFor();
  assert.equal(await textOf(line), 'The news about newer engines cannot be read now.');
  answer = { status: KNOWN, notice: noticeWith({ security: releaseOf('9.9.0') }) };
  await openMenu(page);
  await warning.waitFor();
  assert.match(await textOf(line), /^Engine 9\.9\.0/);
});

test('a refused first reading says nothing, and neither does a failure after it', async () => {
  for (const status of [401, 403]) {
    const { page, asked, line, warning } = await open(null, { status });
    await readings(page, asked, 1);
    assert.equal(await line.count(), 0);
    answer = { status: 502 };
    await openMenu(page);
    await readings(page, asked, 2);
    assert.deepEqual([await line.count(), await warning.count()], [0, 0]);
    await context.close();
  }
});

test('"today" does not outlive the day when the readings fail', async () => {
  const now = new Date(2026, 0, 20, 9, 31);
  const { page, line } = await open(null, { status: { state: 'known', asOf: now.toISOString() }, now });
  await line.getByText('No newer engine release as of today 09:31.').waitFor();
  answer = { status: 502 };
  await page.clock.setFixedTime(new Date(2026, 0, 21, 0, 30));
  await openMenu(page);
  await line.getByText('No newer engine release as of 20 Jan 09:31.').waitFor();
});

test('a reading that fails changes nothing, not even the date; the next good one counts', async () => {
  const { page, asked, warning } = await open(noticeWith({ security: releaseOf('9.9.0') }));
  await warning.waitFor();
  const before = await textOf(warning);
  const wrong = [
    {},
    { status: { state: 'known' }, notice: null },
    { status: { state: 'other' }, notice: null },
    { status: KNOWN },
    { status: KNOWN, notice: noticeWith({ breaking: 'maybe' }) },
    { status: KNOWN, notice: noticeWith({ security: {} }) },
    { status: KNOWN, notice: noticeWith({ advice: { kind: 'update', command: {} } }) },
    { status: KNOWN, notice: noticeWith({ advice: { kind: 'pinned', to: {} } }) },
    { status: KNOWN, notice: noticeWith({ advice: { ...LINE, newest: {} } }) },
    { status: KNOWN, notice: noticeWith({ advice: { kind: 'other' } }) },
  ];
  for (const failure of [{ status: 502 }, ...wrong.map((body) => ({ body }))]) {
    answer = failure;
    const count = asked.length;
    await openMenu(page);
    while (asked.length === count) await page.waitForTimeout(10);
    await page.waitForTimeout(100);
    assert.equal(await textOf(warning), before);
    await openMenu(page);
  }
  answer = { body: { status: KNOWN, notice: null } };
  await openMenu(page);
  await warning.waitFor({ state: 'detached' });
});

test('a refusal takes the news away, by its status alone, and leaves the screen as it is', async () => {
  for (const status of [401, 403]) {
    const { page, line, warning } = await open(noticeWith({ security: releaseOf('9.9.0') }));
    await warning.waitFor();
    await page.getByPlaceholder('Find a page').fill('typed and not saved');
    answer = { status, text: '{"error":' };
    await openMenu(page);
    await warning.waitFor({ state: 'detached' });
    assert.equal(await line.count(), 0);
    assert.equal(await page.getByPlaceholder('Find a page').inputValue(), 'typed and not saved');
    await context.close();
  }
});

test('an answer that comes late does not replace a newer one', async () => {
  const { page, asked, warning } = await open(null);
  await page.waitForTimeout(100);
  answer = { afterMs: 600, body: { status: KNOWN, notice: null } };
  await openMenu(page);
  while (asked.length < 2) await page.waitForTimeout(10);
  await openMenu(page);
  answer = { status: KNOWN, notice: noticeWith({ security: releaseOf('9.9.0') }) };
  await openMenu(page);
  await warning.waitFor();
  await page.waitForTimeout(800);
  assert.equal(await warning.isVisible(), true);
});

test('a line without the fix is said to have none', async () => {
  const advice = { ...LINE, newest: { number: '9.8.7', hasSecurity: false } };
  const { warning } = await open(noticeWith({ security: releaseOf('9.9.0'), advice }));
  await warning.waitFor();
  assert.match(await textOf(warning), /No release of 9\.8 with the security fix is known\./);
  assert.equal(await warning.getByRole('link').count(), 1);
});

test('an account without authority over the installation is told nothing, and does not ask', async () => {
  const { page, asked, line, warning } = await open(noticeWith({ security: releaseOf('9.9.0') }), {
    login: server.orgAdminLoginUrl,
  });
  await page.getByTestId('account-button').click();
  await page.getByTestId('engine-version').waitFor();
  assert.deepEqual([asked.length, await line.count(), await warning.count()], [0, 0, 0]);
});
