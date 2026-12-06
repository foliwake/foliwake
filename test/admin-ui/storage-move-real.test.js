// One real storage move through the dashboard and a REAL `foliwake admin` (not the fixture API): site `a` of
// a site database moves from a local folder to a fresh bucket of the local SeaweedFS, clicked end to end
// (Where to with a real connection check, What moves from the real plan, Confirm with publishing paused, the
// run followed by polling, the done state). Afterwards every file is in the new bucket with the same bytes,
// the old folder is untouched, and no key value reached the browser. Needs the shared store; skipped without.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { closeLocalStores } from '../../dist/store/index.js';
import { closeSiteStores } from '../../dist/sites/store/open.js';
import { startAdmin } from '../admin/helpers.js';
import { launchBrowser } from '../helpers/browser.js';
import {
  freshBucket,
  KEY_ID_ENV,
  KEY_VALUES,
  s3Config,
  SECRET_ENV,
  seaweed,
  skipStore,
  snapshotOf,
  storeOf,
  twoLiveSites,
} from '../core/storage-move-site.js';
import { deleteTestBucket } from '../store/helpers.js';

const made = [];
let fixture;
let admin;
let browser;

before(async () => {
  if (skipStore) return;
  fixture = await twoLiveSites(made);
  const env = { [KEY_ID_ENV]: seaweed.accessKeyId, [SECRET_ENV]: seaweed.secretAccessKey };
  admin = await startAdmin(fixture.project.file, { env });
  browser = await launchBrowser();
});

after(async () => {
  await browser?.close();
  await admin?.stop();
  closeLocalStores();
  closeSiteStores();
  for (const bucket of made) await deleteTestBucket({ ...seaweed, bucket }).catch(() => {});
  await fixture?.project.cleanup();
});

/** A browser page signed in as the installation's owner by opening a sign-in link, as a person would. */
async function signedInPage() {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  const problems = [];
  const bodies = [];
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  page.on('response', async (r) => {
    if (r.url().includes('/api/')) bodies.push(await r.text().catch(() => ''));
  });
  const link = new URL(await admin.signInLink());
  await page.goto(`${admin.origin}${link.pathname}${link.search}`);
  await page.getByTestId('account-button').waitFor();
  return { context, page, problems, bodies };
}

/** Where to: another S3-compatible service, the fresh bucket, the key variables by name; checked. */
async function chooseBucket(drawer, bucket) {
  await drawer.getByRole('radio', { name: /Other S3-compatible/ }).check();
  const field = (name) => drawer.getByRole('textbox', { name, exact: true });
  await field('Endpoint').fill(seaweed.endpoint);
  await field('Region').fill('us-east-1');
  await field('Bucket').fill(bucket);
  await field('Key ID variable').fill(KEY_ID_ENV);
  await field('Secret variable').fill(SECRET_ENV);
  await drawer.getByTestId('check-connection').click();
  await drawer.locator('[data-testid="target-check"][data-outcome="pass"]').waitFor({ timeout: 60_000 });
}

describe('a real move through the dashboard', { skip: skipStore, timeout: 900_000 }, () => {
  test('local folder to SeaweedFS, publishing paused: every file arrives, the old copy is kept', async () => {
    const from = await storeOf(fixture.project.file, 'a');
    const files = await snapshotOf(from);
    const bucket = await freshBucket(made);
    const { context, page, problems, bodies } = await signedInPage();
    await page.evaluate(() => (window.location.hash = '#/sites/a/settings/storage'));
    await page.locator('[data-testid="storage-summary"][data-kind="local"]').waitFor();
    await page.getByRole('button', { name: 'Move storage…' }).click();
    const drawer = page.getByRole('dialog', { name: 'Move a’s storage' });
    await chooseBucket(drawer, bucket);
    await drawer.getByTestId('move-continue').click();
    const amount = drawer.getByTestId('move-plan-amount');
    await amount.waitFor({ timeout: 60_000 });
    assert.match(await amount.innerText(), new RegExp(`^${Object.keys(files).length} files, `));
    await drawer.getByTestId('move-continue').click();
    await drawer.getByRole('checkbox', { name: 'Pause publishing during the move' }).check();
    await drawer.getByRole('textbox', { name: 'Type a to confirm' }).fill('a');
    await drawer.getByTestId('move-continue').click();
    await drawer.waitFor({ state: 'detached' });
    await page.getByTestId('move-run').or(page.getByTestId('move-done')).first().waitFor();
    const done = page.getByTestId('move-done');
    await done.waitFor({ timeout: 600_000 });
    assert.match(await done.innerText(), /Moved to an S3-compatible service today at .* Publishing is open again\./);
    await page.locator('[data-testid="storage-summary"][data-kind="other"]').waitFor();
    assert.match(await page.getByTestId('move-old-copy').innerText(), /The copy on this server’s disk stays/);
    assert.deepEqual(await snapshotOf(s3Config(bucket)), files, 'every file, the same bytes');
    assert.deepEqual(await snapshotOf(from), files, 'the old folder is untouched');
    for (const body of [await page.content(), ...bodies]) {
      for (const value of KEY_VALUES) assert.ok(!body.includes(value), 'no key value reached the browser');
    }
    assert.deepEqual(problems, []);
    await context.close();
  });
});
