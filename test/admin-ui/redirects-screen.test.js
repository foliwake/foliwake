// The Redirects screen in Chrome against a real one-port server with a site whose live and preview tables differ
// (redirects-site.js): what the head says, what an address answers on live and in the preview and by which rule, the
// problems of the source with their table, row and column, the rows in parts with search and changes, what a folder
// rule reaches, a refused table, a site without a table or without a release, access rules, a phone, the keyboard,
// and what stays on the screen while it reads again or a part fails. FOLIWAKE_SHOTS=<folder> keeps screenshots.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { launchBrowser } from '../helpers/browser.js';
import { expectFailure, navigate } from './redirects-errors.js';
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
  let session = null;
  const problems = [];

  /** A signed-in page on the dashboard. The server gives few sign-in links a minute, so one sign-in serves all. */
  async function signedIn(viewport) {
    const isPhone = viewport === PHONE;
    const options = { viewport, hasTouch: isPhone, isMobile: isPhone };
    const context = await browser.newContext(session ? { ...options, storageState: session } : options);
    const opened = await context.newPage();
    opened.setDefaultTimeout(15_000);
    await navigate(opened, problems, () => (session ? opened.goto(t.origin) : t.signIn(opened)));
    await opened.getByRole('heading', { level: 1 }).first().waitFor();
    session ??= await context.storageState();
    return opened;
  }
  async function open(viewport, site = 'paper') {
    const opened = await signedIn(viewport);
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
    await page.getByTestId('redirects-head').filter({ hasText: '8 rows differ.' }).waitFor();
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
      assert.match(answer, /Goes to \/news\/new-bridge \(301, permanent\)/);
      assert.match(answer, /Row \/news\/bridge\.html · moves\.csv, row 2/);
    }
    const soon = await tryAddress('/news/soon');
    assert.match(soon.live, /No answer \(404\)/);
    assert.match(soon.preview, /Goes to \/news\/fresh \(301, permanent\)/);
    const after = page.getByTestId('try-after');
    assert.equal(await after.innerText(), 'Live has no answer yet: the row is in the preview and not published.');
    await shot('02-try-404-1440');
    const folder = await tryAddress('/library/Maps/City');
    assert.match(folder.live, /Goes to \/guides\/maps\/city/);
    assert.match(folder.live, /Folder rule \/library\/\* · moves\.csv, row/);
    await shot('03-try-folder-rule-1440');
    await tryAddress('/nowhere');
    assert.match(await after.innerText(), /^Why not\? A row is left out/);
    const gone = await tryAddress('/news/withdrawn');
    assert.equal(await after.count(), 0);
    assert.match(gone.live, /Gone \(410\)/);
    const fresh = await tryAddress('/news/fresh');
    assert.match(fresh.live, /No answer \(404\)/);
    assert.match(fresh.preview, /A page \(200\)/);
    assert.equal(await after.count(), 0);
    const stands = await tryAddress('/contact');
    assert.match(stands.preview, /A page \(200\)/);
  });

  test('a pasted URL is asked by its path, and the query goes on', async () => {
    const pasted = await tryAddress('https://old.example.com/old-contact?lang=en#top');
    assert.match(await page.getByTestId('try-said').innerText(), /\/old-contact\?lang=en answers/);
    assert.match(pasted.live, /Goes to \/contact\?lang=en/);
    assert.match(pasted.preview, /Goes to \/contact\?from=old \(302, temporary\)/);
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
    assert.equal(await panel.locator('[data-code="REDIRECT_PREFIX"]').count(), 0, 'a rule without a fault is no note');
    const listed = await notes.getByTestId('redirect-problem').count();
    assert.match(await notes.locator('summary').first().innerText(), new RegExp(`^Notes \\(${listed}\\)$`));
    assert.equal(await panel.getByRole('button', { name: 'Show more' }).count(), 0);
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
    assert.ok(!text.includes('Pages reached'), 'the count is said once, in the line that opens the rule');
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
    await page.getByTestId('redirects-read').click();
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
    await page.getByTestId('redirects-read').click();
    await page.getByTestId('check-notes').waitFor();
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

  /** Holds every answer of the procedures that `url` names back by `ms`, while `act` runs. */
  async function slowed(url, ms, act, of = page) {
    await of.route(url, async (route) => {
      await new Promise((resolve) => setTimeout(resolve, ms));
      await route.continue().catch(() => {});
    });
    try {
      return await act();
    } finally {
      await of.unroute(url);
    }
  }
  const refusal = (code, message) => ({ error: { message, code: -32603, data: { coreError: { code, message } } } });
  const inputOf = (request) => JSON.parse(new URL(request.url()).searchParams.get('input') ?? '{}');
  const LISTS = /[/]api[/]rpc[/]redirects[.]list/;
  const CHECKS = /[/]api[/]rpc[/]redirects[.]check/;
  const TRIES = /[/]api[/]rpc[/]redirects[.]testBatch/;
  const READS = /[/]api[/]rpc[/]redirects[.](list|check)/;

  /** Hold one specific response until the assertions on the pending screen finish. */
  async function duringRead(matches, act, pending) {
    const gate = Promise.withResolvers();
    const target = (request) => LISTS.test(request.url()) && matches(inputOf(request));
    const passed = [];
    const pass = async (route) => {
      if (target(route.request())) await gate.promise;
      await route.continue();
    };
    const hold = (route) => passed.push(pass(route));
    await page.route(LISTS, hold);
    try {
      const started = page.waitForRequest(target);
      await act();
      await started;
      await pending();
    } finally {
      gate.resolve();
      await Promise.all(passed);
      await page.unroute(LISTS, hold);
    }
  }

  test('changing the view or search never labels a previous result with the new question', async () => {
    await rows().first().waitFor();
    for (const name of ['Changes', 'Live']) {
      await duringRead(
        ({ channel }) => channel === name.toLowerCase(),
        () => view(name).click(),
        async () => {
          assert.equal(await view(name).getAttribute('aria-pressed'), 'true');
          assert.equal(await rows().count(), 0);
          assert.equal(await said().innerText(), 'Reading the rows…');
        },
      );
      await rows().first().waitFor();
      await view('Preview').click();
      await said()
        .filter({ hasText: `${PREVIEW} rows` })
        .waitFor();
    }
    await duringRead(
      ({ find }) => find === 'missing-address',
      () => search().fill('missing-address'),
      async () => assert.equal(await rows().count(), 0),
    );
    const empty = page.getByTestId('rows-empty');
    await empty.waitFor();
    await duringRead(
      ({ channel }) => channel === 'changes',
      () => view('Changes').click(),
      async () => assert.equal(await empty.count(), 0),
    );
    await empty.waitFor();
    await search().fill('');
    await page.locator('[data-change]').first().waitFor();
    await view('Preview').click();
    await said()
      .filter({ hasText: `${PREVIEW} rows` })
      .waitFor();
  });

  test('a filtered page from another release triggers reconciliation before its rows are shown', async () => {
    const opened = await open(WIDE);
    try {
      await heard('8 rows differ.', opened);
      const requests = [];
      opened.on('request', (request) => {
        if (READS.test(request.url())) requests.push(inputOf(request));
      });
      const stale = { preview: 'earlier', live: 'older', rows: [], total: 0, withheld: 0, cursor: null };
      await opened.route(LISTS, (route) => route.fulfill({ json: { result: { data: stale } } }), { times: 1 });
      await search(opened).fill('bridge');
      await said(opened).filter({ hasText: '3 rows' }).waitFor();
      assert.equal(requests.filter(({ find }) => find === 'bridge').length, 2);
      assert.equal(requests.filter(({ limit }) => limit === 1).length, 3);
      assert.equal(requests.length, 6, 'two pages, three counts and a new source check');
      assert.equal(await rows(opened).count(), 3);
      assert.equal(await opened.getByTestId('rows-empty').count(), 0);
    } finally {
      await opened.context().close();
    }
  });

  test('a malformed successful list becomes a readable failure and the next read recovers', async () => {
    await page.route(LISTS, (route) => route.fulfill({ status: 200, body: '{' }), { times: 1 });
    await page.getByTestId('redirects-read').click();
    const unread = page.getByTestId('rows-unread');
    await unread.waitFor();
    assert.match(await unread.innerText(), /response was unreadable/);
    await page.getByTestId('redirects-read').click();
    await rows().first().waitFor();
    assert.equal(await unread.count(), 0);
  });

  test('reading again keeps what is shown and what the person was doing', async () => {
    await tryAddress('/news/bridge.html');
    await page.getByLabel('Old address').fill('/library/half-typ');
    const notes = page.getByTestId('check-notes');
    if (!(await notes.evaluate((node) => node.open))) await notes.locator('summary').first().click();
    await slowed(READS, 1200, async () => {
      await page.getByTestId('redirects-read').click();
      await page.locator('[data-testid="redirects-problems"][aria-busy="true"]').waitFor();
      assert.equal(await rows().count(), 100);
      assert.match(await page.getByTestId('try-live').innerText(), /Goes to \/news\/new-bridge/);
      assert.match(await page.getByTestId('redirects-head').innerText(), /^Live: 241 rows\./);
      await shot('13-reading-again-1440');
      await page.locator('[data-testid="redirects-problems"][aria-busy="false"]').waitFor();
    });
    assert.equal(await page.getByLabel('Old address').inputValue(), '/library/half-typ');
    assert.equal(await notes.evaluate((node) => node.open), true);
    assert.equal(await page.getByTestId('redirects-read').evaluate((node) => node === document.activeElement), true);
    assert.equal(await rows().count(), 100);
  });

  test('Try answers before the first list, without restarting it', async () => {
    const opened = await signedIn(WIDE);
    const gate = Promise.withResolvers();
    const lists = [];
    try {
      await opened.route(LISTS, async (route) => {
        lists.push(inputOf(route.request()).channel);
        await gate.promise;
        await route.continue();
      });
      const first = opened.waitForRequest(LISTS);
      await opened.evaluate(() => (window.location.hash = '#/sites/paper/redirects'));
      await first;
      const answer = await tryAddress('/news/bridge.html', opened);
      assert.match(answer.live, /Goes to \/news\/new-bridge/);
      assert.equal(await rows(opened).count(), 0, 'the rows were still on their way');
      assert.deepEqual(lists, ['preview']);
      gate.resolve();
      await heard('8 rows differ.', opened);
      assert.deepEqual(lists, ['preview', 'live', 'changes']);
    } finally {
      gate.resolve();
      await opened.context().close();
    }
  });

  test('rows appear and can be filtered while the first source check is still pending', async () => {
    const opened = await signedIn(WIDE);
    const gate = Promise.withResolvers();
    const requests = [];
    try {
      await opened.route(READS, async (route) => {
        const request = route.request();
        const check = CHECKS.test(request.url());
        requests.push(check ? 'check' : inputOf(request).channel);
        if (check) await gate.promise;
        await route.continue();
      });
      const comparison = opened.waitForResponse((response) => inputOf(response.request()).channel === 'changes');
      await opened.evaluate(() => (window.location.hash = '#/sites/paper/redirects'));
      await comparison;
      await heard(`Live: ${LIVE} rows.`, opened);
      await rows(opened).first().waitFor();
      assert.equal(await rows(opened).count(), 100);
      assert.equal(await opened.getByTestId('check-said').count(), 0);
      const head = opened.getByTestId('redirects-head');
      assert.equal(await head.innerText(), `Live: ${LIVE} rows. Preview: ${PREVIEW} rows.`);
      await view('Live', opened).click();
      await said(opened)
        .filter({ hasText: `${LIVE} rows` })
        .waitFor();
      await search(opened).fill('bridge');
      await said(opened).filter({ hasText: '3 rows' }).waitFor();
      gate.resolve();
      await heard('8 rows differ.', opened);
      assert.equal(await rows(opened).count(), 3);
      assert.deepEqual(requests.sort(), ['changes', 'check', 'live', 'live', 'live', 'preview']);
    } finally {
      gate.resolve();
      await opened.context().close();
    }
  });

  test('an early Try survives three conflicting source checks', async () => {
    const opened = await signedIn(WIDE);
    const gate = Promise.withResolvers();
    let checks = 0;
    try {
      await opened.route(CHECKS, async (route) => {
        checks++;
        await gate.promise;
        const data = { release: 'different-preview', problems: [], total: 0, cursor: null };
        await route.fulfill({ json: { result: { data } } });
      });
      await opened.evaluate(() => (window.location.hash = '#/sites/paper/redirects'));
      await rows(opened).first().waitFor();
      const answer = await tryAddress('/news/soon', opened);
      assert.match(answer.live, /No answer \(404\)/);
      assert.match(answer.preview, /Goes to \/news\/fresh/);
      await heard(`Live: ${LIVE} rows.`, opened);
      gate.resolve();
      await heard('The releases keep changing.', opened);
      assert.equal(checks, 3);
      assert.equal(await opened.getByTestId('try-live').innerText(), answer.live);
      assert.equal(await opened.getByTestId('try-preview').innerText(), answer.preview);
      assert.equal(
        await opened.getByTestId('redirects-head').innerText(),
        `Live: ${LIVE} rows. Preview: ${PREVIEW} rows.`,
      );
    } finally {
      gate.resolve();
      await opened.context().close();
    }
  });

  test('after giving up, a list of yet another release says so and does not read for ever', async () => {
    const opened = await signedIn(WIDE);
    let disagree = false;
    let later = false;
    try {
      await opened.route(READS, (route) => {
        const check = CHECKS.test(route.request().url());
        const data = check
          ? { release: 'different-preview', problems: [], total: 0, cursor: null }
          : { live: 'later-live', preview: 'later-preview', rows: [], total: 0, withheld: 0, cursor: null };
        const altered = check ? disagree : later;
        return altered ? route.fulfill({ json: { result: { data } } }) : route.continue();
      });
      await opened.evaluate(() => (window.location.hash = '#/sites/paper/redirects'));
      await heard('8 rows differ.', opened);
      disagree = true;
      await opened.getByTestId('redirects-read').click();
      await heard('The releases keep changing.', opened);
      later = true;
      await view('Live', opened).click();
      const unread = opened.getByTestId('rows-unread');
      await unread.waitFor();
      assert.match(await unread.innerText(), /The releases keep changing\. Read again/);
      [disagree, later] = [false, false];
      await opened.getByTestId('redirects-read').click();
      await rows(opened).first().waitFor();
      assert.equal(await unread.count(), 0);
    } finally {
      await opened.context().close();
    }
  });

  for (const source of [false, true]) {
    const panel = source ? 'redirects-problems' : 'redirects-rows';
    const message = source ? 'It was checked again.' : 'They were read again.';
    test(`${panel} announces a restart only when a replacement page arrives`, async () => {
      const first = await t.operator.redirects.check({ site: 'paper', channel: 'preview', limit: 1 });
      assert.ok(first.cursor);
      const opened = await signedIn(WIDE);
      let disagree = false;
      let attempts = 0;
      try {
        await opened.route(READS, (route) => {
          const request = route.request();
          const check = CHECKS.test(request.url());
          if (inputOf(request).cursor) {
            const data = check ? { ...first, release: 'changed' } : { preview: 'changed', rows: [] };
            return route.fulfill({ json: { result: { data } } });
          }
          if (!check) return route.continue();
          if (disagree) attempts++;
          const data = disagree ? { ...first, release: 'different-preview' } : first;
          return route.fulfill({ json: { result: { data } } });
        });
        await opened.evaluate(() => (window.location.hash = '#/sites/paper/redirects'));
        await heard('8 rows differ.', opened);
        const list = opened.getByTestId(panel);
        const more = list.getByRole('button', { name: 'Show more' });
        const before = await list.innerText();
        const tried = await tryAddress('/news/bridge.html', opened);
        disagree = true;
        await more.click();
        await heard('The releases keep changing.', opened);
        assert.equal(attempts, 3);
        assert.equal(await opened.getByTestId('try-live').innerText(), tried.live);
        assert.equal(await list.innerText(), before);
        assert.ok(!(await list.innerText()).includes(message));
        disagree = false;
        await more.click();
        await heard(message, opened);
        assert.equal(await opened.getByText(/releases keep changing/).count(), 0);
      } finally {
        await opened.context().close();
      }
    });
  }

  test('a preview table that cannot be read is told in the rows, and live and the field stay', async () => {
    const message = 'The publisher refused this operation.';
    const damaged = await open(WIDE);
    try {
      await damaged.route(LISTS, (route) => {
        if (inputOf(route.request()).channel === 'live') return route.continue();
        expectFailure(damaged, route.request(), 422);
        return route.fulfill({ status: 422, json: refusal('PUBLISH_REDIRECTS_INVALID', message) });
      });
      await damaged.getByTestId('redirects-read').click();
      const unread = damaged.getByTestId('rows-unread');
      await unread.waitFor();
      assert.match(await unread.innerText(), /The rows of the preview cannot be read\.\s+The publisher refused/);
      await damaged.waitForFunction(() =>
        document.querySelector('[data-testid="redirects-head"]').innerText.includes('Preview: the rows cannot'),
      );
      await heard(`Live: ${LIVE} rows.`, damaged);
      const head = await damaged.getByTestId('redirects-head').innerText();
      assert.equal(head, `Live: ${LIVE} rows. Preview: the rows cannot be read.`);
      const answer = await tryAddress('/news/bridge.html', damaged);
      assert.match(answer.live, /Goes to \/news\/new-bridge/);
      assert.equal(await damaged.getByTestId('check-said').count(), 1);
      await unread.scrollIntoViewIfNeeded();
      await shot('14-preview-unread-1440', damaged);
      await view('Live', damaged).click();
      await rows(damaged).first().waitFor();
      assert.equal(await rows(damaged).count(), 100);
      assert.equal(await unread.count(), 0);
    } finally {
      await damaged.context().close();
    }
  });

  test('with access rules the screen counts what is hidden and never says "the same"', async () => {
    const closed = await open(WIDE, 'closed');
    try {
      await closed.waitForFunction(() =>
        document.querySelector('[data-testid="redirects-head"]')?.innerText.includes('differs'),
      );
      const head = await closed.getByTestId('redirects-head').innerText();
      const differ = 'No row that is shown differs; 2 more changes are hidden by the access rules.';
      const hidden =
        'Not counted: rows at addresses that the access rules of the site close (1 on live, 3 in the preview).';
      assert.equal(head, `Live: 1 row. Preview: 1 row. ${differ} ${hidden}`);
      assert.equal(await view('Changes', closed).locator('span').innerText(), '0 visible');
      await view('Changes', closed).click();
      const empty = closed.getByTestId('rows-empty');
      await empty.waitFor();
      const none = 'No change among the rows that are shown. 2 changes are hidden by the access rules of the site.';
      assert.equal((await empty.innerText()).trim(), none);
      assert.ok(!(await closed.locator('main').innerText()).includes('/closed/'), 'no closed address is shown');
      await shot('15-access-rules-1440', closed);
    } finally {
      await closed.context().close();
    }
  });

  test('a site that names a table and has no release is told that there is no preview yet', async () => {
    const fresh = await open(WIDE, 'fresh');
    try {
      const block = fresh.getByTestId('redirects-no-release');
      await block.waitFor();
      assert.match(await block.innerText(), /No preview yet/);
      assert.equal(await fresh.getByTestId('redirects-empty').count(), 0);
      await shot('16-no-release-1440', fresh);
    } finally {
      await fresh.context().close();
    }
  });

  test('a part that failed to come is said, and the word goes when the next try brings it', async () => {
    let failures = 1;
    await page.route(LISTS, (route) => {
      const isPart = inputOf(route.request()).cursor !== undefined;
      if (!isPart || failures-- <= 0) return route.continue();
      expectFailure(page, route.request(), 500);
      return route.fulfill({ status: 500, json: refusal('INTERNAL', 'The operation failed unexpectedly.') });
    });
    try {
      const panel = page.getByTestId('redirects-rows');
      await panel.getByRole('button', { name: 'Show more' }).click();
      await heard('The operation failed unexpectedly.');
      assert.equal(await rows().count(), 100);
      await panel.getByRole('button', { name: 'Show more' }).click();
      await page.waitForFunction(() => document.querySelectorAll('[data-testid="redirect-row"]').length === 200);
      assert.ok(!(await panel.innerText()).includes('The operation failed unexpectedly.'));
    } finally {
      await page.unroute(LISTS);
    }
  });

  test('search waits for the end of typing and cancels the pass before', async () => {
    const asked = [];
    const cancelled = [];
    const finds = (request) => LISTS.test(request.url()) && inputOf(request).find !== undefined;
    const onAsked = (request) => {
      if (!finds(request)) return;
      const { find } = inputOf(request);
      asked.push(find);
      if (find === 'brid') expectFailure(page, request, 'net::ERR_ABORTED');
    };
    const onFailed = (request) => finds(request) && cancelled.push(inputOf(request).find);
    page.on('request', onAsked);
    page.on('requestfailed', onFailed);
    try {
      await search().pressSequentially('bridge', { delay: 120 });
      await page.waitForFunction(() => document.querySelectorAll('[data-testid="redirect-row"]').length === 3);
      assert.deepEqual(asked, ['bridge']);
      await slowed(LISTS, 1500, async () => {
        await search().fill('brid');
        await page.waitForTimeout(800);
        const last = page.waitForResponse((response) => inputOf(response.request()).find === 'today');
        await search().fill('today');
        await last;
        await page.locator('[data-testid="redirects-rows"] [aria-busy="false"]').waitFor();
      });
      assert.equal(await said().innerText(), '1 row');
      assert.deepEqual(asked, ['bridge', 'brid', 'today']);
      assert.deepEqual(cancelled, ['brid']);
    } finally {
      page.off('request', onAsked);
      page.off('requestfailed', onFailed);
      await search().fill('');
      await page.waitForFunction(() => document.querySelectorAll('[data-testid="redirect-row"]').length === 100);
    }
  });

  test('a publication refreshes Try independently while the lists stay locked', async () => {
    const soon = await tryAddress('/news/soon');
    assert.match(soon.live, /No answer \(404\)/);
    const field = page.getByLabel('Old address');
    await field.fill('/unfinished');
    const { preview } = await t.operator.sites.status({ site: 'paper' });
    const operation = await t.operator.channels.publish({
      site: 'paper',
      pages: ['fresh'],
      expect: { preview: preview.site_release },
      includeRedirects: true,
      acceptRedirectOmissions: true,
    });
    const end = await t.operator.operations.wait({
      site: 'paper',
      id: operation.id,
      until: 'commit',
      timeoutMs: 120_000,
    });
    assert.equal(end.state, 'succeeded');
    const head = page.getByTestId('redirects-head');
    const more = page.getByTestId('redirects-rows').getByRole('button', { name: 'Show more' });
    const gate = Promise.withResolvers();
    await page.route(TRIES, async (route) => {
      await gate.promise;
      await route.continue();
    });
    try {
      await duringRead(
        ({ channel }) => channel === 'changes',
        () => page.getByTestId('redirects-read').click(),
        async () => {
          assert.equal(await head.innerText(), `Live: ${LIVE} rows. Preview: ${PREVIEW} rows. 8 rows differ.`);
          assert.equal(await more.isDisabled(), true);
          assert.match(await page.getByTestId('try-live').innerText(), /No answer \(404\)/);
          gate.resolve();
          await page.getByTestId('try-live').filter({ hasText: 'Goes to /news/fresh' }).waitFor();
          assert.equal(await more.isDisabled(), true);
          assert.equal(await field.inputValue(), '/unfinished');
        },
      );
    } finally {
      gate.resolve();
      await page.unroute(TRIES);
    }
    await head.filter({ hasText: 'They are the same.' }).waitFor();
    assert.equal(await head.innerText(), `Live: ${PREVIEW} rows. Preview: ${PREVIEW} rows. They are the same.`);
    assert.equal(await field.inputValue(), '/unfinished');
    assert.match(await page.getByTestId('try-live').innerText(), /Goes to \/news\/fresh/);
    assert.equal(await page.getByTestId('try-after').count(), 0);
    assert.equal(await more.isEnabled(), true);
  });

  test('nothing failed in the page, and the list had all its parts', () => {
    assert.ok(ITEMS > 200, 'the list is longer than two parts');
    assert.deepEqual(problems, []);
  });
});
