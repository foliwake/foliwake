// Collections in the dashboard, in a real browser over a real admin on a folder store: what waits on Pages, with the
// command for who may publish alone, and a rollback that changes nothing but the records of a collection.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { signInBrowser, startAdmin } from '../admin/helpers.js';
import { launchBrowser } from '../helpers/browser.js';
import { configuredSite, SITE } from './configured-site.js';
import { recipe } from './lookup-site.js';

const call = { site: SITE };

/** A full preview of the rows, as an operation of core; its release. */
async function previewed({ core, finished, rows }, next = null) {
  if (next !== null) await rows(next);
  const { preview } = await core.sites.status({ ...call, operations: 'none' });
  const expect = { preview: preview?.site_release ?? null };
  return (await finished(await core.channels.preview({ ...call, pages: null, expect }))).siteRelease;
}

async function published(site, next = null, pages = []) {
  const preview = await previewed(site, next);
  const request = { ...call, pages, collections: ['recipes'], expect: { preview } };
  return (await site.finished(await site.core.channels.publish(request))).siteRelease;
}

/** Answers `sites.access` as the server does, without the right to publish. */
const withoutPublishing = (page) =>
  page.route(/\/api\/rpc\/sites\.access\?/, async (route) => {
    const answer = await route.fetch();
    if (!answer.ok()) return route.fulfill({ response: answer });
    const body = await answer.json();
    body.result.data.actions['publish.live'] = false;
    return route.fulfill({ response: answer, json: body });
  });

test('collections on Pages and in the question of a rollback', { timeout: 300_000 }, async (t) => {
  const site = await configuredSite(t);
  const first = await published(site, null, ['help']);
  await published(site, [recipe('soup', 'Second')]);
  await previewed(site, [recipe('soup', 'Third')]);
  const admin = await startAdmin(site.config);
  t.after(() => admin.stop());
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const open = async (hash, prepare = async () => {}) => {
    const page = await (await browser.newContext()).newPage();
    await prepare(page);
    await signInBrowser(page, admin);
    await page.goto(`${admin.origin}/${hash}`);
    return page;
  };

  const waitingOn = async (page) => {
    const waiting = page.getByTestId('waiting-collections');
    await waiting.getByText('Recipes: 1 changed in any field').click();
    await waiting.getByText('changed in any field: home/soup').waitFor();
    return waiting;
  };
  const ofPublisher = await waitingOn(await open(`#/sites/${SITE}/pages`));
  await ofPublisher.getByText('foliwake publish --site kitchen --collection recipes').waitFor();
  const reader = await open(`#/sites/${SITE}/pages`, withoutPublishing);
  const ofReader = await waitingOn(reader);
  await reader.waitForLoadState('networkidle');
  assert.ok(!(await ofReader.innerText()).includes('foliwake publish'), 'no command for who may not publish');

  const history = await open(`#/sites/${SITE}/history/${first}`);
  await history.getByTestId('make-live-button').click();
  const dialog = history.getByTestId('make-live-dialog');
  assert.match(await dialog.getByTestId('rollback-collections').innerText(), /Collections\s+recipes\s+Changed/);
  assert.match(await dialog.getByTestId('rollback-only-listed').innerText(), /no page changes/);
  await dialog.getByTestId('make-live-confirm').click();
  await history.locator('[data-testid="live-change-result"][data-state="succeeded"]').waitFor({ timeout: 60_000 });
  const [recipes] = (await site.core.sites.status({ ...call, operations: 'none' })).collections;
  assert.deepEqual([recipes.count, recipes.versions], [3, 2], 'the records of the first version');
});
