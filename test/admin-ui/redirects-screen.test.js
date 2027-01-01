// The Redirects screen in Chrome against a real one-port server with a site whose live and preview tables differ
// (redirects-site.js): what the head says, what an address answers on live and in the preview and by which rule, the
// problems of the source with their table, row and column, the rows in parts with search and changes, what a folder
// rule reaches, a refused table, a site without a table, a phone, and the keyboard. FOLIWAKE_SHOTS=<folder> keeps
// screenshots.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { launchBrowser } from '../helpers/browser.js';
import { ITEMS, SECOND, redirectsServer } from './redirects-site.js';

const SHOTS = process.env.FOLIWAKE_SHOTS;
const WIDE = { width: 1440, height: 1000 };
const PHONE = { width: 390, height: 844 };
const LIVE = 241;
const PREVIEW = 245;

describe('the Redirects screen', { timeout: 280_000 }, () => {
  let t;
  let browser;
  let page;
  const problems = [];

  async function open(viewport, site = 'paper') {
    const isPhone = viewport === PHONE;
    const context = await browser.newContext({ viewport, hasTouch: isPhone, isMobile: isPhone });
    const opened = await context.newPage();
    opened.setDefaultTimeout(15_000);
    opened.on('console', (m) => m.type() === 'error' && problems.push(m.text()));
    opened.on('pageerror', (error) => problems.push(String(error)));
    await t.signIn(opened);
    await opened.getByRole('heading', { level: 1 }).first().waitFor();
    await opened.evaluate((to) => (window.location.hash = to), `#/sites/${site}/redirects`);
    await opened.getByRole('heading', { level: 1, name: 'Redirects' }).waitFor();
    return opened;
  }
  async function shot(name, of = page) {
    if (!SHOTS) return;
    await mkdir(SHOTS, { recursive: true });
    await of.waitForLoadState('networkidle');
    await of.waitForTimeout(300);
    await of.screenshot({ path: path.join(SHOTS, `${name}.png`) });
  }
  const rows = (of = page) => of.getByTestId('redirect-row');
  const said = (of = page) => of.getByTestId('rows-said');
  const view = (name, of = page) => of.getByTestId('rows-view').getByRole('button', { name });
  const search = (of = page) => of.getByRole('searchbox', { name: 'Search rows' });
  const heard = (text, of = page) => of.waitForFunction((t) => document.body.innerText.includes(t), text);
  async function tryAddress(address, of = page) {
    await of.getByLabel('Old address').fill(address);
    await of.getByRole('button', { name: 'Try', exact: true }).click();
    await of.getByTestId('try-live').waitFor();
    const live = await of.getByTestId('try-live').innerText();
    return { live, preview: await of.getByTestId('try-preview').innerText() };
  }

  before(async () => {
    t = await redirectsServer();
    browser = await launchBrowser();
    page = await open(WIDE);
    await page.getByTestId('check-said').waitFor();
  });
  after(async () => {
    await browser?.close();
    await t?.close();
  });

  test('stands in the rail after Pages, counts the rows and names the tables', async () => {
    const links = await page.getByRole('navigation', { name: 'Site sections' }).getByRole('link').allInnerTexts();
    assert.deepEqual(links.slice(0, 3), ['Pages', 'Redirects', 'Media']);
    const current = page.getByRole('navigation', { name: 'Site sections' }).locator('[aria-current="page"]');
    assert.equal(await current.innerText(), 'Redirects');
    const head = await page.getByTestId('redirects-head').innerText();
    assert.equal(head, `Live: ${LIVE} rows. Preview: ${PREVIEW} rows. 8 rows differ.`);
    const tables = await page.getByTestId('redirects-tables').innerText();
    assert.equal(tables, 'Tables: moves.csv · archive/old-links.csv · archive/items.csv');
    assert.match(await page.title(), /Redirects/);
    await shot('01-screen-1440');
  });

  test('an address answers for live and for the preview, with the row that gives the answer', async () => {
    const moved = await tryAddress('/news/bridge.html');
    for (const answer of [moved.live, moved.preview]) {
      assert.match(answer, /Goes on \(301, permanent\) to \/news\/new-bridge/);
      assert.match(answer, /Row \/news\/bridge\.html · moves\.csv, row 2/);
    }
    const soon = await tryAddress('/news/soon');
    assert.match(soon.live, /No answer \(404\)/);
    assert.match(soon.preview, /Goes on \(301, permanent\) to \/news\/fresh/);
    assert.match(await page.getByTestId('try-said').innerText(), /Why not\?/);
    await shot('02-try-404-1440');
    const folder = await tryAddress('/library/Maps/City');
    assert.match(folder.live, /to \/guides\/maps\/city/);
    assert.match(folder.live, /Folder rule \/library\/\* · moves\.csv, row/);
    await shot('03-try-folder-rule-1440');
    const gone = await tryAddress('/news/withdrawn');
    assert.match(gone.live, /Gone \(410\)/);
    const stands = await tryAddress('/contact');
    assert.match(stands.preview, /A page \(200\)/);
  });

  test('a pasted URL is asked by its path, and the query goes on', async () => {
    const pasted = await tryAddress('https://old.example.com/old-contact?lang=en#top');
    assert.match(await page.getByTestId('try-said').innerText(), /\/old-contact\?lang=en answers/);
    assert.match(pasted.live, /to \/contact\?lang=en/);
    assert.match(pasted.preview, /Goes on \(302, temporary\) to \/contact\?from=old/);
    await page.getByLabel('Old address').fill('   ');
    await page.getByRole('button', { name: 'Try', exact: true }).click();
    await heard('Type an old address');
  });

  test('the rows that are left out are named with table, row, column and what to do', async () => {
    const panel = page.getByTestId('redirects-problems');
    assert.match(await panel.innerText(), /checked against the pages of the preview/);
    assert.equal(await page.getByTestId('check-said').innerText(), `${PREVIEW} rows are ready. 2 rows are left out.`);
    const missing = panel.locator('[data-code="REDIRECT_TARGET_MISSING"]');
    const text = await missing.innerText();
    assert.match(text, /Left out/);
    const row = SECOND.indexOf('/press,/no-such-page,301') + 2;
    assert.match(text, new RegExp(`moves\\.csv, row ${row}, column Destination`));
    assert.match(text, /The new address is no published page\. Point directly to a published page\./);
    assert.match(await panel.locator('[data-code="REDIRECT_SOURCE_OCCUPIED"]').innerText(), /A page stands at the old/);
    assert.ok(!(await panel.innerText()).includes('/no-such-page'), 'a cell is named, never shown');
    const notes = page.getByTestId('check-notes');
    assert.equal(await notes.evaluate((node) => node.open), false);
    await notes.locator('summary').first().click();
    assert.match(await notes.innerText(), /Pages still stand in the old folder/);
    await shot('04-problems-notes-1440');
  });

  test('the rows come a hundred at a time, and the keyboard stays where it was', async () => {
    assert.equal(await rows().count(), 100);
    assert.equal(await page.getByTestId('redirects-rows').getByTestId('amount').innerText(), `100 of ${PREVIEW}`);
    const more = page.getByTestId('redirects-rows').getByRole('button', { name: 'Show more' });
    await more.focus();
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="redirect-row"]').length === 200);
    assert.equal(await more.evaluate((node) => node === document.activeElement), true);
    await page.keyboard.press('Enter');
    await page.waitForFunction((n) => document.querySelectorAll('[data-testid="redirect-row"]').length === n, PREVIEW);
    const amount = page.getByTestId('redirects-rows').getByTestId('amount');
    assert.equal(await amount.innerText(), `${PREVIEW} of ${PREVIEW}`);
    assert.equal(await amount.evaluate((node) => node === document.activeElement), true);
  });

  test('search looks in both addresses, says when nothing fits, and is cleared', async () => {
    await search().fill('bridge');
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="redirect-row"]').length === 3);
    assert.equal(await said().innerText(), '3 rows');
    await search().fill('Bridge');
    await page.getByTestId('rows-empty').waitFor();
    const none = await page.getByTestId('rows-empty').innerText();
    assert.match(none, /No row has “Bridge” in an address\. Capitals matter\./);
    await shot('05-search-none-1440');
    await page.getByRole('button', { name: 'Show all rows' }).click();
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="redirect-row"]').length === 100);
    assert.equal(await search().inputValue(), '');
  });

  test('a folder rule opens to what it reaches', async () => {
    await search().fill('/library/*');
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="redirect-row"]').length === 2);
    const rule = rows().filter({ hasText: '/library/*.html' });
    assert.match(await rule.innerText(), /Folder rule/);
    const plain = rows().filter({ hasNotText: '.html' });
    const coverage = plain.getByTestId('redirect-coverage');
    assert.match(await coverage.locator('summary').innerText(), /^Reaches 2 pages$/);
    await coverage.locator('summary').click();
    const text = await coverage.innerText();
    assert.match(text, /\/library\/maps\/city\s*→\s*goes to\s*\/guides\/maps\/city/);
    assert.match(text, /1 page stays at the old address and wins:\s*\/library\/kept/);
    await rule.getByTestId('redirect-coverage').locator('summary').click();
    const ending = await rule.getByTestId('redirect-coverage').innerText();
    assert.match(ending, /1 row for one address wins over this rule:\s*\/library\/map\.html/);
    await shot('06-folder-rule-1440');
    await search().fill('');
  });

  test('Changes shows what is added, replaced and removed against live', async () => {
    await search().fill('');
    await view('Changes').click();
    await page.waitForFunction(() => document.querySelectorAll('[data-change]').length === 8);
    const kinds = await page.locator('[data-change]').evaluateAll((all) => all.map((row) => row.dataset.change));
    assert.deepEqual([...new Set(kinds)].sort(), ['added', 'removed', 'replaced']);
    const replaced = rows().filter({ hasText: '/old-contact' }).filter({ hasText: 'Replaced' });
    assert.match(await replaced.innerText(), /\/contact\?from=old[\s\S]*was\s+\/contact\s+\(301, permanent\)/);
    assert.match(await page.locator('[data-change="removed"]').innerText(), /\/leaflet/);
    await shot('07-changes-1440');
    await view('Live').click();
    const isSaid = (text) => document.querySelector('[data-testid="rows-said"]').innerText === text;
    await page.waitForFunction(isSaid, `${LIVE} rows`);
    await view('Preview').click();
  });

  test('a phone shows the same without a sideways scroll', async () => {
    const phone = await open(PHONE);
    try {
      await phone.getByTestId('check-said').waitFor();
      await rows(phone).first().waitFor();
      await shot('08-screen-390', phone);
      await tryAddress('/news/soon', phone);
      await shot('09-try-390', phone);
      await phone.getByTestId('redirects-rows').scrollIntoViewIfNeeded();
      await view('Changes', phone).click();
      await phone.waitForFunction(() => document.querySelectorAll('[data-change]').length === 8);
      await view('Changes', phone).scrollIntoViewIfNeeded();
      await phone.evaluate(() => window.scrollBy(0, 300));
      await shot('10-changes-390', phone);
      const widths = await phone.evaluate(() => [document.scrollingElement.scrollWidth, window.innerWidth]);
      assert.ok(widths[0] <= widths[1], `the page is ${widths[0]} px wide in a window of ${widths[1]}`);
    } finally {
      await phone.context().close();
    }
  });

  test('a table with an error is refused, and the screen says what stays', async () => {
    await t.table('moves.csv', [...SECOND, '/news/soon,/offers,301']);
    await page.getByTestId('redirects-read').getByRole('button', { name: 'Read again' }).click();
    await heard('The table is refused.');
    const panel = page.getByTestId('redirects-problems');
    const text = await panel.innerText();
    assert.match(text, /Repair 1 error in the source first\. Live and the preview keep the rows they have\./);
    assert.match(text, /Refuses the table\s+moves\.csv, row 17, column Source/);
    assert.match(text, /The old address stands in two rows\. Keep only one row for this address\./);
    assert.match(text, /See moves\.csv, row 7\./);
    assert.match(text, /Not checked yet:/);
    const head = await page.getByTestId('redirects-head').innerText();
    assert.equal(head, `Live: ${LIVE} rows. Preview: ${PREVIEW} rows. 8 rows differ.`);
    await panel.scrollIntoViewIfNeeded();
    await shot('11-refused-1440');
    await t.table('moves.csv', SECOND);
  });

  test('a site without a table says how to begin and links to the guide', async () => {
    const plain = await open(WIDE, 'plain');
    try {
      const empty = plain.getByTestId('redirects-empty');
      await empty.waitFor();
      assert.match(await empty.innerText(), /No redirect table yet/);
      assert.match(await empty.innerText(), /redirects:\s+from:\s+- path: moves\.csv/);
      const guide = empty.getByRole('link', { name: /Keep old addresses working/ });
      assert.equal(await guide.getAttribute('href'), 'https://docs.foliwake.org/guide/redirects');
      assert.equal(await plain.getByTestId('redirects-try').count(), 0);
      await shot('12-no-table-1440', plain);
    } finally {
      await plain.context().close();
    }
  });

  test('nothing failed in the page, and the list had all its parts', () => {
    assert.ok(ITEMS > 200, 'the list is longer than two parts');
    assert.deepEqual(problems, []);
  });
});
