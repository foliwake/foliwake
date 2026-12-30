// «Finish it» in a real browser against a real `foliwake admin` and engine, on an S3 endpoint of this process, with
// operations that really stopped halfway: the store goes away while live is being written, a command is killed in the
// middle of it, the cache refuses its update, another host holds the site.
// FOLIWAKE_SCREENSHOT_DIR: screenshots of each state, at 1280 and 390 px.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, describe, test } from 'node:test';

import { launchBrowser } from '../helpers/browser.js';
import { codePrepareThroughCore } from '../helpers/core-sync.js';
import { makeProject } from '../publish/sites-helpers.js';
import { startS3Server } from '../inspect/s3-server.js';
import { CLI, signInBrowser, startAdmin } from '../admin/helpers.js';

const BUCKET = 'example-recover';
const LIVE_REF = 'refs/live.json';
const SHOTS = process.env.FOLIWAKE_SCREENSHOT_DIR;
const PURGE_TOKEN = 'recover-purge-token-value-4471';
const RECOVER = '/api/rpc/operations.recover';

/** A cache that answers BAN, or refuses it. Raw TCP: Node's HTTP parser does not know the method. */
async function startCache() {
  const cache = { healthy: true, banned: 0 };
  const server = net.createServer((socket) => {
    socket.on('error', () => {});
    socket.once('data', () => {
      if (cache.healthy) cache.banned += 1;
      const status = cache.healthy ? '200 OK' : '503 Service Unavailable';
      socket.end(`HTTP/1.1 ${status}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const close = () => new Promise((resolve) => server.close(resolve));
  return Object.assign(cache, { url: `http://127.0.0.1:${server.address().port}`, close });
}

/** Sends a held request on as the browser would: the server refuses a call without its own origin. */
async function asThePage(route) {
  const headers = await route.request().allHeaders();
  return route.fetch({ headers: { ...headers, origin: new URL(route.request().url()).origin } });
}

describe('finishing what stopped halfway (real server, browser)', { timeout: 600_000 }, () => {
  let project;
  let s3;
  let cache;
  let admin;
  let browser;
  const saved = {};
  const errors = [];
  const settings = {
    FOLIWAKE_SETTLE_DELAY_MS: '200',
    FOLIWAKE_LOCK_WAIT_MS: '1500',
    FOLIWAKE_ADMIN_REFRESH_TIMEOUT_MS: '1500',
    RECOVER_PURGE_TOKEN: PURGE_TOKEN,
  };
  const cliArgs = (args) => [CLI, ...args, '--config', project.file, '--site', 'a', '--json'];
  /** A command to its end. Not `spawnSync`: this process serves the store and the cache the command talks to. */
  const cli = (...args) =>
    new Promise((resolve) => {
      const options = { env: { ...process.env, ...settings }, timeout: 90_000 };
      execFile(process.execPath, cliArgs(args), options, (error, _stdout, stderr) => {
        resolve({ status: error ? (error.code ?? 1) : 0, stderr });
      });
    });
  const run = async (...args) => {
    const { status, stderr } = await cli(...args);
    assert.equal(status, 0, `${args.join(' ')}: ${stderr}`);
  };
  const live = async () => JSON.parse((await s3.store.get(LIVE_REF)).body.toString('utf8'));

  /**
   * The store goes away with the next write of live, and stays away until `storeIsBack()`. `arrives`: that write is
   * carried out, and only its answer is lost. Resolves when the write came.
   */
  function storeGoesAway({ arrives }) {
    return new Promise((resolve) => {
      let gone = false;
      const isLiveWrite = (method, key) => method === 'PUT' && key === LIVE_REF;
      s3.faults.override = (method, key) => {
        if (gone) return 'reset';
        if (!isLiveWrite(method, key)) return null;
        gone = true;
        resolve();
        return arrives ? null : 'reset';
      };
      s3.state.loses = isLiveWrite;
    });
  }
  const storeIsBack = () => {
    s3.faults.override = null;
    s3.state.loses = () => false;
  };

  const inDatabase = (use) => {
    const db = new DatabaseSync(project.site('a').dbPath);
    try {
      return use(db);
    } finally {
      db.close();
    }
  };

  async function open(hash, { width = 1280, colorScheme = 'light' } = {}) {
    const context = await browser.newContext({ viewport: { width, height: 900 }, colorScheme });
    const page = await context.newPage();
    const sent = [];
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('request', (r) => r.url().includes(RECOVER) && sent.push(r.url()));
    await signInBrowser(page, admin);
    await page.goto(`${admin.origin}/${hash}`);
    return { page, context, sent };
  }

  /** The state as it stands, on a desktop and a phone, light and dark, without a horizontal scroll. */
  async function shoot(page, name) {
    const size = page.viewportSize();
    for (const [width, height] of [
      [1280, 900],
      [390, 844],
    ]) {
      await page.setViewportSize({ width, height });
      const fits = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
      assert.equal(fits, true, `${name} at ${width}px scrolls sideways`);
      if (!SHOTS) continue;
      const about = page.locator('[data-testid="recover-action"], [data-testid="live-delivery-finished"]');
      if ((await about.count()) > 0) await about.first().evaluate((e) => e.scrollIntoView({ block: 'center' }));
      for (const colorScheme of ['light', 'dark']) {
        await page.emulateMedia({ colorScheme });
        await page.screenshot({ path: path.join(SHOTS, `${name}-${width}-${colorScheme}.png`) });
      }
      await page.emulateMedia({ colorScheme: 'light' });
    }
    await page.setViewportSize(size);
  }

  /** A command killed while it writes live; its lease is over at once instead of after half a minute. */
  async function killedWhileGoingLive(store, ...args) {
    const written = storeGoesAway(store);
    const env = { ...process.env, ...settings };
    const child = spawn(process.execPath, cliArgs(args), { env, stdio: 'ignore' });
    const gone = new Promise((resolve) => child.once('exit', resolve));
    const early = gone.then(() => assert.fail(`${args.join(' ')} ended before it wrote live`));
    await Promise.race([written, early]);
    early.catch(() => {});
    child.kill('SIGKILL');
    await gone;
    storeIsBack();
    inDatabase((db) => db.exec("UPDATE core_operations SET lease_until = 1 WHERE state = 'running'"));
  }

  const setHelp = (title) =>
    writeFile(
      path.join(project.root, 'a-content', 'help.md'),
      `---\nid: help\npath: /help\ntitle: ${title}\n---\n\n# ${title}\n\nHelp text ${title}.\n`,
    );

  async function publishHelp(page) {
    await page.locator('tr[data-path="/help"]').waitFor();
    await page.getByRole('button', { name: 'Select none' }).click();
    await page.locator('tr[data-path="/help"]').getByRole('checkbox').check();
    await page.getByRole('button', { name: 'Publish 1 page…', exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Publish 1 page', exact: true }).click();
  }

  before(async () => {
    for (const [key, value] of Object.entries(settings)) {
      saved[key] = process.env[key];
      process.env[key] = value;
    }
    s3 = await startS3Server({ bucket: BUCKET, md5Etags: true });
    cache = await startCache();
    project = await makeProject({ ids: ['a'], endpoint: s3.endpoint, buckets: { a: BUCKET } });
    const config = JSON.parse(await readFile(project.file, 'utf8'));
    config.cache = { url: cache.url };
    config.sites[0].cache = { purgeTokenEnv: 'RECOVER_PURGE_TOKEN' };
    await writeFile(project.file, JSON.stringify(config, null, 2));
    assert.equal((await codePrepareThroughCore({ configFile: project.file, site: 'a' })).code, 0);
    await run('publish', 'home', 'questions');
    await run('preview');
    admin = await startAdmin(project.file, { env: settings });
    browser = await launchBrowser();
  });

  after(async () => {
    await browser?.close();
    await admin?.stop();
    await project?.cleanup();
    await s3?.close();
    await cache?.close();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    assert.deepEqual(errors, []);
  });

  test('Pages: a publication whose answer never came is finished here, after a yes that names it', async () => {
    const before = await live();
    const { page, context, sent } = await open('#/sites/a/pages');
    void storeGoesAway({ arrives: false });
    await publishHelp(page);
    const result = page.locator('[data-testid="publish-result"][data-phase="unknown"]');
    await result.waitFor({ timeout: 60_000 });
    assert.match(await result.innerText(), /^Not known yet whether live changed\./);
    storeIsBack();
    const button = result.getByTestId('recover-button');
    await button.waitFor();
    await shoot(page, 'pages-unknown');

    await button.click();
    const dialog = page.getByTestId('recover-confirm');
    await dialog.waitFor();
    assert.match(await dialog.getByTestId('recover-goes-live').innerText(), /^Publication of 1 page: help \(started/);
    assert.match(await dialog.innerText(), /What did not arrive may go live now/);
    assert.equal(await dialog.locator('[data-cancel]').evaluate((e) => e === document.activeElement), true);
    await shoot(page, 'pages-confirm');
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'detached' });
    assert.equal(
      await button.evaluate((e) => e === document.activeElement),
      true,
      'the keyboard is back on the button',
    );
    assert.deepEqual([sent.length, (await live()).generation], [0, before.generation], 'a no changes nothing');

    await page.keyboard.press('Enter');
    await dialog.getByTestId('recover-confirm-button').click();
    const outcome = result.getByTestId('recover-result');
    await outcome.waitFor({ timeout: 60_000 });
    const now = await live();
    assert.equal(now.generation, before.generation + 1, 'the publication went live');
    assert.match(await outcome.innerText(), new RegExp(`^It went live as version ${now.generation}\\.`));
    assert.equal(await outcome.evaluate((e) => e === document.activeElement), true, 'the keyboard is on the result');
    assert.equal(await result.getByTestId('recover-button').count(), 0, 'nothing is left to finish');
    assert.doesNotMatch(await result.innerText(), /Not known yet/, 'the title does not contradict the result');
    assert.equal(sent.length, 1);
    await shoot(page, 'pages-finished');
    await context.close();
  });

  test('Activity: a command killed on its way to live; a click by keyboard, one request, the row settles', async () => {
    const before = await live();
    await killedWhileGoingLive({ arrives: false }, 'page', 'unpublish', 'help', '--latest-live', '--yes');
    const { page, context, sent } = await open('#/sites/a/history/activity');
    const row = page.locator('li[data-kind="unpublish"][data-state="stopped"]');
    await row.waitFor();
    assert.match(await row.innerText(), /Seems to have stopped/);
    await row.getByTestId('recover-button').waitFor();
    await page.waitForLoadState('networkidle');
    assert.equal(await page.getByTestId('recover-button').count(), 1, 'only the row that stopped offers it');
    await shoot(page, 'activity-stopped');
    await row.getByTestId('recover-button').focus();
    await page.keyboard.press('Enter');
    const dialog = page.getByTestId('recover-confirm');
    assert.match(await dialog.getByTestId('recover-goes-live').innerText(), /^Taking off live 1 page: help/);
    await dialog.getByTestId('recover-confirm-button').dblclick();
    const done = page.locator('li[data-kind="unpublish"][data-state="succeeded"]').first();
    await done.getByTestId('recover-result').waitFor({ timeout: 60_000 });
    assert.match(await done.getByTestId('recover-result').innerText(), /^It went live as version \d+\./);
    assert.equal((await live()).generation, before.generation + 1);
    assert.equal(sent.length, 1, 'a double click sends once');
    await shoot(page, 'activity-finished');
    await page.reload();
    await done.waitFor();
    assert.equal(await page.getByTestId('recover-button').count(), 0, 'after a reload nothing is offered');
    await context.close();
  });

  test('a lost answer: the page asks the operation, never sends again, and a reload goes on following', async () => {
    await killedWhileGoingLive({ arrives: true }, 'page', 'unpublish', 'questions', '--latest-live', '--yes');
    const { page, context, sent } = await open('#/sites/a/history/activity');
    let answered = false;
    await page.route(`**${RECOVER}`, async (route) => {
      await asThePage(route);
      answered = true;
      await route.abort();
    });
    // What the page reads while the answer is on its way: still stopped, until it was reloaded.
    let hide = true;
    const stopped = { state: 'running', abandoned: true, result: undefined, finishedAt: undefined };
    await page.route('**/api/rpc/operations.get*', async (route) => {
      const response = await asThePage(route);
      const body = await response.json();
      if (hide) Object.assign(body.result.data, stopped);
      await route.fulfill({ response, json: body });
    });
    const row = page.locator('li[data-kind="unpublish"]').first();
    await row.getByTestId('recover-button').click();
    await page.getByTestId('recover-confirm-button').click();
    await page.locator('[data-testid="recover-action"][data-step="running"]').waitFor();
    while (!answered) await page.waitForTimeout(50);
    assert.match(await row.getByTestId('recover-button').innerText(), /Finishing…/);
    assert.equal(await row.getByTestId('recover-button').getAttribute('aria-disabled'), 'true');
    await shoot(page, 'activity-running');
    await page.reload();
    hide = false;
    await row.getByTestId('recover-result').waitFor({ timeout: 30_000 });
    assert.match(await row.getByTestId('recover-result').innerText(), /^It went live as version \d+\./);
    assert.equal(sent.length, 1, 'sent once, also over the reload');
    await context.close();
  });

  test('the cache update: refused with the reason, then complete, without a question or a new release', async () => {
    cache.healthy = false;
    await setHelp('Help again');
    await run('preview');
    const { page, context, sent } = await open('#/sites/a/pages');
    await publishHelp(page);
    const result = page.locator('[data-testid="publish-result"][data-phase="unconfirmed"]');
    await result.waitFor({ timeout: 60_000 });
    const { generation } = await live();
    await page.reload();
    // The page waits over a minute for a cache that refuses; here two seconds do.
    await page.route(`**${RECOVER}`, (route) => {
      const input = { ...route.request().postDataJSON(), waitMs: 2000 };
      return route.continue({ postData: JSON.stringify(input) });
    });
    const note = page.locator('[data-testid="live-delivery"][data-delivery="pending"]');
    await note.waitFor();
    assert.equal(await page.getByTestId('live-cache').innerText(), 'Cache update pending');
    await shoot(page, 'cache-pending');
    await note.getByTestId('recover-button').click();
    const failed = note.locator('[data-testid="recover-result"][data-outcome="failed"]');
    await failed.waitFor({ timeout: 60_000 });
    assert.match(await failed.innerText(), /^The cache update is not complete yet: .*503[\s\S]*It stays recorded\./);
    await shoot(page, 'cache-refused');

    cache.healthy = true;
    inDatabase((db) => db.exec("UPDATE invalidations SET due_at = 1 WHERE state = 'pending'"));
    await note.getByTestId('recover-button').click();
    const finished = page.getByTestId('live-delivery-finished');
    await finished.waitFor({ timeout: 60_000 });
    assert.match(await finished.innerText(), new RegExp(`^Cache update complete for version ${generation}\\.`));
    assert.equal(await page.getByTestId('live-cache').innerText(), 'Cache updated');
    assert.equal((await live()).generation, generation, 'nothing was published again');
    assert.equal(sent.length, 2);
    await shoot(page, 'cache-finished');
    await finished.getByRole('button', { name: 'Dismiss' }).click();
    await finished.waitFor({ state: 'detached' });
    await context.close();
  });

  test('a site another host holds: refused as busy, nothing changed, the command stays as advice', async () => {
    await killedWhileGoingLive({ arrives: false }, 'page', 'unpublish', 'help', '--latest-live', '--yes');
    const before = await live();
    const hold = `INSERT OR REPLACE INTO state_lock (id, owner, pid, host, command, acquired_at)
      VALUES (1, 'x', 1, 'replaced-container', 'publish', '2026-12-05T10:00:00.000Z')`;
    inDatabase((db) => db.exec(hold));
    const { page, context } = await open('#/sites/a/history/activity');
    const row = page.locator('li[data-kind="unpublish"]').first();
    await row.getByTestId('recover-button').click();
    await page.getByTestId('recover-confirm-button').click();
    const busy = row.locator('[data-testid="recover-result"][data-outcome="busy"]');
    await busy.waitFor({ timeout: 60_000 });
    assert.match(await busy.innerText(), /^Another operation of this site is using it, so nothing was changed\./);
    assert.match(
      await busy.getByTestId('recover-command').innerText(),
      /foliwake operation recover --break-lock --wait/,
    );
    assert.equal((await live()).generation, before.generation);
    assert.equal(await row.getAttribute('data-state'), 'stopped', 'the row is not taken either');
    await shoot(page, 'activity-busy');
    inDatabase((db) => db.exec("DELETE FROM state_lock WHERE owner = 'x'"));
    await context.close();
  });

  test('another publication stops while the question is open: nothing is done, and it asks again', async () => {
    const before = await live();
    const { page, context, sent } = await open('#/sites/a/history/activity');
    const id = await page.locator('li[data-state="stopped"]').getAttribute('data-operation');
    const row = page.locator(`li[data-operation="${id}"]`);
    await row.getByTestId('recover-button').click();
    const list = page.getByTestId('recover-goes-live').locator('li');
    await list.first().waitFor();
    assert.equal(await list.count(), 1);
    await killedWhileGoingLive({ arrives: false }, 'page', 'unpublish', 'home', '--latest-live', '--yes');
    await page.getByTestId('recover-confirm-button').click();
    await page.getByTestId('recover-again').waitFor();
    assert.equal(await list.count(), 2);
    assert.match(await list.allInnerTexts().then((texts) => texts.join(' ')), /help.*home|home.*help/);
    assert.equal((await live()).generation, before.generation, 'the first yes changed nothing');
    await shoot(page, 'confirm-again');
    await page.getByTestId('recover-confirm-button').click();
    await row.getByTestId('recover-result').waitFor({ timeout: 60_000 });
    assert.ok((await live()).generation > before.generation);
    assert.equal(sent.length, 2);
    await context.close();
  });

  test('what may go live cannot be read: nothing is sent, no button, the reason and the command', async () => {
    await run('preview');
    await run('publish', 'questions');
    await killedWhileGoingLive({ arrives: false }, 'page', 'unpublish', 'questions', '--latest-live', '--yes');
    const { page, context, sent } = await open('#/sites/a/history/activity');
    const row = page.locator('li[data-state="stopped"]');
    await row.getByTestId('recover-button').waitFor();
    s3.faults.override = () => 'reset';
    await row.getByTestId('recover-button').click();
    const unread = row.locator('[data-testid="recover-result"][data-outcome="unread"]');
    await unread.waitFor({ timeout: 60_000 });
    assert.match(await unread.innerText(), /^What may go live could not be read, so nothing was started\./);
    assert.match(await unread.getByTestId('recover-command').innerText(), /foliwake operation recover --wait/);
    assert.deepEqual([await row.getByTestId('recover-button').count(), sent.length], [0, 0]);
    await shoot(page, 'activity-unread');
    storeIsBack();
    await context.close();
  });

  test('a role that may not finish it reads who can, and gets no button', async () => {
    const { page, context } = await open('#/sites/a/history');
    await page.route('**/api/rpc/sites.access*', async (route) => {
      const response = await asThePage(route);
      const body = await response.json();
      body.result.data.actions.preview = false;
      await route.fulfill({ response, json: body });
    });
    inDatabase((db) => db.exec("UPDATE core_operations SET lease_until = 1 WHERE state = 'running'"));
    await page.goto(`${admin.origin}/#/sites/a/history/activity`);
    const who = page.locator('li[data-state="stopped"]').getByTestId('recover-who');
    await who.waitFor();
    assert.match(await who.innerText(), /Your role may not finish it/);
    assert.equal(await page.getByTestId('recover-button').count(), 0);
    await context.close();
  });
});
