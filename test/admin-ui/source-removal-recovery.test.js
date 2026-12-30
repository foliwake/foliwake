// A removal whose preview stopped halfway, in a real browser against a REAL `foliwake admin` and a real site: the
// server is killed while it makes the preview and started again, and nothing works on it any more. The dialog and the
// row say so and offer the one «Finish it»; then the plan of now is asked about, and the removal goes on.
// FOLIWAKE_SCREENSHOT_DIR: screenshots of each state, at 1280 and 390 px.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { withStateLease } from '../../dist/sources/snapshots.js';
import { signInBrowser, startAdmin } from '../admin/helpers.js';
import { launchBrowser } from '../helpers/browser.js';
import { movedSite, useFixturePlugins } from '../sources/source-removal-site.js';

const STEP = { timeout: 90_000 };
const SHOTS = process.env.FOLIWAKE_SCREENSHOT_DIR;

let browser;

before(async () => {
  browser = await launchBrowser();
});
after(() => browser?.close());

/** Holds the site, so a preview that starts now waits for it; the answer lets it go. */
async function holdSite({ dbPath }) {
  let release;
  const released = new Promise((resolve) => (release = resolve));
  let lease;
  await new Promise((resolve, reject) => {
    const hold = () => (resolve(), released);
    lease = withStateLease({ dbPath }, 'hold it', () => new Date(), hold);
    lease.catch(reject);
  });
  return async () => {
    release();
    await lease;
  };
}

/** The site, its admin server, which can be killed and started again at the same address, and a signed-in context. */
async function dashboard(t) {
  const site = await movedSite(t);
  let admin = await startAdmin(site.file);
  t.after(() => admin.stop());
  const { origin, port } = admin;
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  t.after(() => context.close());
  const problems = [];
  const sent = [];
  const open = async () => {
    const page = await context.newPage();
    page.on('pageerror', (error) => problems.push(error.message));
    page.on('request', (request) => {
      const name = /\/api\/rpc\/(sources\.remove|channels\.preview|operations\.recover)$/.exec(request.url())?.[1];
      if (name) sent.push(name);
    });
    await signInBrowser(page, admin);
    await page.goto(`${origin}/#/sites/a/sources`);
    await page.getByTestId('source-list').waitFor();
    return { page, dialog: page.getByTestId('removal-dialog') };
  };
  const killAndStart = async () => {
    admin.child.kill('SIGKILL');
    await admin.stop();
    admin = await startAdmin(site.file, { port });
    // Its claim is over at once instead of after half a minute.
    site.sql("UPDATE core_operations SET lease_until = 1 WHERE state = 'running'");
  };
  return { site, open, killAndStart, problems, sent };
}

const bodyIn = ({ dialog }, state) => dialog.locator(`[data-testid="removal-body"][data-state="${state}"]`);
const rowOf = ({ page }, state) => page.locator(`li[data-removed-source="drive"][data-state="${state}"]`);

async function agree({ dialog }) {
  await dialog.getByTestId('removal-confirm-id').fill('drive');
  await dialog.getByTestId('removal-yes').click();
}

/** Takes `drive` out up to its preview, and lets the server die while it makes that. */
async function stopHalfway({ site, killAndStart }, view) {
  await view.page.locator('li[data-source="drive"]').getByTestId('source-menu-button').click();
  await view.page.getByRole('button', { name: 'Remove source…' }).click();
  await bodyIn(view, 'asking').waitFor(STEP);
  let letGo;
  // The site is held only once the source is out: the removal needs it too.
  const hold = async (route) => {
    letGo = await holdSite(site);
    await route.continue();
  };
  await view.page.route('**/api/rpc/channels.preview', hold, { times: 1 });
  const started = view.page.waitForResponse('**/api/rpc/channels.preview', STEP);
  await agree(view);
  const { result } = await (await started).json();
  await view.dialog.locator('[data-step="preview"][data-state="run"]').waitFor(STEP);
  await killAndStart();
  await letGo();
  return result.data.id;
}

/** On a desktop and on a phone, without anything wider than the screen or the dialog. */
async function fits({ page, dialog }, name) {
  const size = page.viewportSize();
  for (const [width, height] of [
    [1280, 900],
    [390, 844],
  ]) {
    await page.setViewportSize({ width, height });
    const isOpen = (await dialog.count()) > 0;
    const about = isOpen ? dialog : page.locator('html');
    const wider = await about.evaluate((element) => element.scrollWidth - element.clientWidth);
    assert.ok(wider <= 0, `${name} at ${width} px: ${wider} px wider`);
    if (!isOpen) await page.getByTestId('removed-sources').scrollIntoViewIfNeeded();
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${name}-${width}.png`) });
  }
  await page.setViewportSize(size);
}

describe('a removal whose preview stopped halfway', { timeout: 600_000 }, () => {
  useFixturePlugins();

  test('the open dialog says so, finishes it, asks about the plan of now, and goes on', async (t) => {
    const all = await dashboard(t);
    const { site, sent } = all;
    const live = await site.liveNow();
    const view = await all.open();
    const { page, dialog } = view;
    const id = await stopHalfway(all, view);
    await bodyIn(view, 'stopped').waitFor(STEP);
    await dialog.getByRole('heading', { name: 'The removal of Fixture pages (drive) stopped halfway' }).waitFor();
    assert.equal(await dialog.locator('[data-step="preview"]').getAttribute('data-state'), 'paused');
    await dialog.getByTestId('recover-button').waitFor();
    await fits(view, 'removal-stopped-dialog');

    await dialog.getByRole('button', { name: 'Close', exact: true }).click();
    const row = rowOf(view, 'stopped');
    assert.match(await row.innerText(), /Removal stopped halfway/);
    await row.getByTestId('recover-button').waitFor();
    await fits(view, 'removal-stopped-row');
    await row.getByRole('button', { name: /^Go on…/ }).click();
    await page.setViewportSize({ width: 390, height: 844 });
    assert.deepEqual(sent, ['sources.remove', 'channels.preview'], 'nothing was started by looking at it');

    await dialog.getByTestId('recover-button').click();
    await bodyIn(view, 'asking').waitFor(STEP);
    assert.match(await dialog.getByTestId('removal-again').innerText(), /stopped halfway is finished[\s\S]*not made/);
    assert.equal(await bodyIn(view, 'asking').evaluate((body) => body === document.activeElement), true);
    const closed = await site.core((core) => core.operations.get({ site: 'a', id }));
    assert.equal(closed.state, 'failed', 'closed, and not started again');
    assert.deepEqual(sent.slice(2), ['operations.recover']);
    await fits(view, 'removal-stopped-asked');

    await agree(view);
    await bodyIn(view, 'ended').waitFor(STEP);
    assert.deepEqual(sent.slice(3), ['channels.preview', 'sources.remove']);
    assert.equal((await site.plan('drive')).next, 'wait');
    assert.equal(await site.liveNow(), live);
    assert.deepEqual(all.problems, []);
  });

  /** The source is out and the preview after it is there, but its server died before it ended the operation. */
  async function diedAfterCommit(site, leaseUntil) {
    await site.remove('drive', (await site.plan('drive')).expect);
    await site.startPreview();
    const [{ id }] = site.sql("SELECT id FROM core_operations WHERE kind = 'preview' ORDER BY rowid DESC LIMIT 1");
    const died = "SET state = 'running', result = NULL, finished_at = NULL, lease_until = ?";
    site.sql(`UPDATE core_operations ${died} WHERE id = ?`, leaseUntil, id);
    return id;
  }

  test('its claim has not run out yet: the comparison waits until it shows that it stopped', async (t) => {
    const all = await dashboard(t);
    const { site, sent } = all;
    const id = await diedAfterCommit(site, Date.now() + 3_600_000);
    const view = await all.open();
    await rowOf(view, 'unfinished')
      .getByRole('button', { name: /^Go on…/ })
      .click();
    await bodyIn(view, 'asking').waitFor(STEP);
    const followed = view.page.waitForResponse(/\/api\/rpc\/operations\.get\?/, STEP);
    await agree(view);
    await followed;
    assert.deepEqual(sent, [], 'nothing is compared while it looks as if it ran');
    site.sql('UPDATE core_operations SET lease_until = 1 WHERE id = ?', id);
    await bodyIn(view, 'stopped').waitFor(STEP);
    await view.dialog.getByTestId('recover-button').click();
    await bodyIn(view, 'asking').waitFor(STEP);
    await agree(view);
    await bodyIn(view, 'ended').waitFor(STEP);
    assert.deepEqual(sent, ['operations.recover', 'sources.remove']);
  });

  test('the server died when the preview was there already: it is finished before the comparison', async (t) => {
    const all = await dashboard(t);
    const { site, sent } = all;
    const id = await diedAfterCommit(site, 1);
    assert.equal((await site.plan('drive')).next, 'remove', 'only the comparison is left');
    const view = await all.open();
    await rowOf(view, 'stopped').getByTestId('recover-button').waitFor(STEP);
    await rowOf(view, 'stopped')
      .getByRole('button', { name: /^Go on…/ })
      .click();
    await bodyIn(view, 'stopped').waitFor(STEP);
    await view.dialog.getByTestId('recover-button').click();
    await bodyIn(view, 'asking').waitFor(STEP);
    assert.match(await view.dialog.getByTestId('removal-again').innerText(), /The preview was made after all/);
    await agree(view);
    await bodyIn(view, 'ended').waitFor(STEP);
    assert.deepEqual(sent, ['operations.recover', 'sources.remove'], 'no other preview');
    const closed = await site.core((core) => core.operations.get({ site: 'a', id }));
    assert.equal(closed.state, 'succeeded');
  });

  for (const state of ['running', 'unknown']) {
    test(`a page opened later (${state}): finished in its row or in the dialog, before any question`, async (t) => {
      const all = await dashboard(t);
      const { site, sent } = all;
      const first = await all.open();
      const id = await stopHalfway(all, first);
      await first.page.close();
      site.sql('UPDATE core_operations SET state = ? WHERE id = ?', state, id);
      sent.length = 0;
      const view = await all.open();
      const row = rowOf(view, 'stopped');
      await row.getByTestId('recover-button').waitFor(STEP);
      if (state === 'running') {
        await row.getByTestId('recover-button').click();
        await rowOf(view, 'unfinished').waitFor(STEP);
        await rowOf(view, 'unfinished')
          .getByRole('button', { name: /^Go on…/ })
          .click();
      } else {
        await row.getByRole('button', { name: /^Go on…/ }).click();
        await bodyIn(view, 'stopped').waitFor(STEP);
        assert.equal(await view.dialog.getByTestId('removal-confirm-id').count(), 0, 'not asked yet');
        await view.dialog.getByTestId('recover-button').click();
      }
      await bodyIn(view, 'asking').waitFor(STEP);
      await agree(view);
      await bodyIn(view, 'ended').waitFor(STEP);
      assert.deepEqual(sent, ['operations.recover', 'channels.preview', 'sources.remove']);
      assert.equal((await site.plan('drive')).next, 'wait');
      assert.deepEqual(all.problems, []);
    });
  }
});
