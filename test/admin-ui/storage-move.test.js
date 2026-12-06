// Settings › Storage in a real browser against the FIXTURE API, with core's storage procedures routed to
// the synthetic answers of storage-routes.js: the summary of each kind and detail level, Check now, and the
// "Move storage…" drawer up to the connection check (every outcome, focus and keyboard, a phone's width).
// No key value may reach the page. System Chrome via playwright-core, like the other browser tests.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { launchBrowser } from '../helpers/browser.js';
import { routeStorage, SENTINEL } from './storage-routes.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const ENV = { LEARN2_R2_KEY_ID: SENTINEL, LEARN_R2_ACCESS_KEY_ID: SENTINEL, LEARN_R2_SECRET_ACCESS_KEY: SENTINEL };

let outDir;
let server;
let browser;
const problems = [];

before(async () => {
  outDir = await mkdtemp(path.join(tmpdir(), 'foliwake-admin-ui-storage-'));
  const { build } = await import('vite');
  const configFile = path.join(ROOT, 'admin-ui/vite.config.ts');
  await build({ configFile, logLevel: 'warn', build: { outDir, emptyOutDir: true } });
  const { startFixtureServer } = await import('../../admin-ui/dev/serve-built.js');
  server = await startFixtureServer({ dir: outDir, env: ENV, delayMs: 20 });
  browser = await launchBrowser();
});

after(async () => {
  await browser?.close();
  await server?.close();
  if (outDir) await rm(outDir, { recursive: true, force: true });
});

/** A page that records page errors and every API answer (to look for key values in them). */
async function recordedPage(viewport) {
  const context = await browser.newContext({ viewport });
  const page = await context.newPage();
  const bodies = [];
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  page.on('console', (m) => {
    if (m.type() !== 'error') return;
    // Expected refusals of the fixture API (the same rule as dashboard.test.js) are not page errors.
    if (/status of (403|404|409)/.test(m.text()) && m.location().url.includes('/api/')) return;
    problems.push(`${m.text()} ${m.location().url}`);
  });
  page.on('response', async (r) => {
    if (r.url().includes('/api/')) bodies.push(await r.text().catch(() => ''));
  });
  return { context, page, bodies };
}

/**
 * Signs in as the owner and opens learn's Storage tab. The storage procedures answer from storage-routes.js;
 * with `{ fixture: true }` the fixture API's own implementations answer instead.
 */
async function openStorage(options = {}, viewport = { width: 1280, height: 900 }) {
  const { context, page, bodies } = await recordedPage(viewport);
  const storage = options.fixture ? null : await routeStorage(page, options);
  await page.goto(server.loginUrl);
  await page
    .getByTestId('site-name')
    .filter({ hasText: /^learn$/ })
    .waitFor();
  await page.evaluate(() => (window.location.hash = '#/sites/learn/settings/storage'));
  await page.getByTestId('storage-summary').waitFor();
  return { context, page, storage, bodies };
}

const text = (locator) => locator.innerText();

/** No key value in the page, its storage or any API answer. */
async function assertNoSecret(page, bodies) {
  const kept = await page.evaluate(() => JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage }));
  for (const haystack of [await page.content(), kept, ...bodies]) {
    assert.ok(!haystack.includes(SENTINEL), 'a key value reached the browser');
  }
}

test('summary of R2: the sentence, Stored, account, key names both set, Last check; Details closed', async () => {
  const { page, context, bodies } = await openStorage({ summary: 'r2' });
  const summary = page.getByTestId('storage-summary');
  assert.equal(await summary.getAttribute('data-kind'), 'r2');
  assert.equal(
    await text(page.getByTestId('storage-sentence')),
    'learn’s releases are in Cloudflare R2 bucket foliwake-learn.',
  );
  const facts = await text(page.getByTestId('storage-facts'));
  assert.match(facts, /Stored\s+3,912 files, 2\.4 GB/);
  assert.match(facts, /Account\s+4b1d9c07a2e5f86d31c0b9e7d4a2f1e9/);
  assert.match(facts, /Keys\s+LEARN_R2_KEY_ID\s+LEARN_R2_SECRET\s+Both set on the server/);
  assert.match(facts, /Last check\s+Today 10:20, readable and writable\s+Check now/);
  assert.equal(await page.getByTestId('storage-details').getAttribute('open'), null, 'Details starts closed');
  await page.getByTestId('storage-details').locator('summary').click();
  const details = await text(page.getByTestId('storage-details'));
  assert.match(details, /Endpoint\s+https:\/\/4b1d9c07a2e5f86d31c0b9e7d4a2f1e9\.r2\.cloudflarestorage\.com/);
  assert.match(details, /Bucket\s+foliwake-learn/);
  assert.match(details, /Region\s+auto/);
  await assertNoSecret(page, bodies);
  await context.close();
});

test('summary of this server’s disk, AWS S3 and another service: only the facts of each kind', async () => {
  const { page, context, storage } = await openStorage({ summary: 'local' });
  const reload = async (kind) => {
    storage.summary = kind;
    await page.reload();
    await page
      .getByTestId('storage-summary')
      .and(page.locator(`[data-kind="${kind}"]`))
      .waitFor();
    return text(page.getByTestId('storage-summary'));
  };
  let shown = await text(page.getByTestId('storage-summary'));
  assert.match(shown, /learn’s releases are on this server’s disk\./);
  assert.match(shown, /Free space\s+38 GB left/);
  assert.doesNotMatch(shown, /Keys|Account|Region/);
  shown = await reload('s3');
  assert.match(shown, /in AWS S3 bucket foliwake-learn in eu-west-1\./);
  assert.match(shown, /Keys\s+LEARN_S3_KEY_ID/);
  assert.doesNotMatch(shown, /Free space|Account/);
  shown = await reload('other');
  assert.match(
    shown,
    /on an S3-compatible service at https:\/\/s3\.hel1\.storage\.example\.net, bucket foliwake-learn\./,
  );
  assert.match(shown, /Region\s+us-east-1/);
  assert.match(shown, /The secret is not set on the server/);
  assert.match(shown, /Stored\s+Not counted yet/);
  assert.match(shown, /Last check\s+Not checked yet/);
  await context.close();
});

test('a summary with details hidden: kind, Stored and Last check; no bucket, no Check now, no move', async () => {
  const { page, context } = await openStorage({ summary: 'member' });
  const summary = page.getByTestId('storage-summary');
  assert.equal(await summary.getAttribute('data-details'), 'hidden');
  assert.equal(await text(page.getByTestId('storage-sentence')), 'learn’s releases are in Cloudflare R2.');
  const shown = await text(summary);
  assert.doesNotMatch(shown, /foliwake-learn|Keys|Account|Details/);
  assert.match(shown, /Stored\s+3,912 files/);
  assert.equal(await page.getByTestId('storage-check-now').count(), 0);
  assert.equal(await page.getByRole('button', { name: 'Move storage…' }).count(), 0);
  assert.match(await text(page.getByTestId('storage-who-can-move')), /Only the owner of this Foliwake installation/);
  await context.close();
});

test('when the server cannot move storage, Move storage… is disabled with core’s reason', async () => {
  const { page, context } = await openStorage({ summary: 'inFile' });
  assert.equal(await page.getByRole('button', { name: 'Move storage…' }).isDisabled(), true);
  assert.match(await text(page.getByTestId('storage-move-hint')), /listed in its configuration file/);
  await context.close();
});

test('Check now asks first on a bucket, then checks and shows the result; on disk it checks at once', async () => {
  const { page, context, storage } = await openStorage({ summary: 'r2' });
  await page.getByTestId('storage-check-now').click();
  const confirm = page.getByTestId('storage-check-confirm');
  assert.match(await text(confirm), /creates temporary files under _probe\/ in foliwake-learn/);
  await confirm.getByRole('button', { name: 'Cancel' }).click();
  assert.equal(storage.checkNow, 0, 'cancel sends nothing');
  await page.getByTestId('storage-check-now').click();
  await page.getByRole('button', { name: 'Write and delete test files' }).click();
  await page.getByTestId('storage-check-result').and(page.locator('[data-ok="true"]')).waitFor();
  assert.equal(storage.checkNow, 1);
  storage.summary = 'local';
  await page.reload();
  await page.locator('[data-testid="storage-summary"][data-kind="local"]').waitFor();
  await page.getByTestId('storage-check-now').click();
  await page.getByTestId('storage-check-result').waitFor();
  assert.equal(storage.checkNow, 2, 'disk: no confirmation');
  await context.close();
});

/** Opens the drawer from Move storage…. */
async function openDrawer(page) {
  await page.getByRole('button', { name: 'Move storage…' }).click();
  const drawer = page.getByRole('dialog', { name: 'Move learn’s storage' });
  await drawer.waitFor();
  return drawer;
}

/** A field of the drawer by its exact label. */
const field = (drawer, name) => drawer.getByRole('textbox', { name, exact: true });

/** Picks R2 and fills its fields with variable names. */
async function fillR2(drawer, { secret = 'LEARN2_R2_SECRET' } = {}) {
  await drawer.getByRole('radio', { name: /Cloudflare R2/ }).check();
  await field(drawer, 'Account ID').fill('4b1d9c07a2e5f86d31c0b9e7d4a2f1e9');
  await field(drawer, 'Bucket').fill('foliwake-learn2');
  await field(drawer, 'Key ID variable').fill('LEARN2_R2_KEY_ID');
  await field(drawer, 'Secret variable').fill(secret);
}

const focused = (page) =>
  page.evaluate(() => document.activeElement?.getAttribute('name') ?? document.activeElement?.textContent);

test('the drawer: focus inside, the kinds, Continue explains why not, Escape returns focus', async () => {
  const { page, context, storage } = await openStorage({ summary: 'local' });
  const drawer = await openDrawer(page);
  assert.equal(await focused(page), 'move-kind', 'focus starts on the first place');
  assert.equal(await drawer.getByRole('radio', { name: /This server’s disk/ }).isDisabled(), true, 'disk to disk');
  assert.match(await text(drawer.getByTestId('move-where')), /This server’s disk\s*Now/);
  const go = drawer.getByTestId('move-continue');
  assert.equal(await go.getAttribute('aria-disabled'), 'true');
  assert.equal(await text(drawer.getByTestId('move-why-not')), 'Pick a place first.');
  await page.keyboard.press('ArrowDown');
  assert.equal(await drawer.getByRole('radio', { name: /AWS S3/ }).isChecked(), true, 'arrows move the choice');
  assert.equal(await field(drawer, 'Region').count(), 1);
  assert.equal(await text(drawer.getByTestId('move-why-not')), 'Check the connection first.');
  for (let i = 0; i < 30; i += 1) await page.keyboard.press('Tab');
  assert.ok(await drawer.evaluate((d) => d.contains(document.activeElement)), 'Tab stays in the drawer');
  await go.focus();
  await page.keyboard.press('Enter');
  assert.equal(await drawer.getByTestId('move-next-update').count(), 0, 'Continue does nothing before a pass');
  await page.keyboard.press('Escape');
  await drawer.waitFor({ state: 'detached' });
  const button = page.getByRole('button', { name: 'Move storage…' });
  assert.equal(await button.evaluate((el) => el === document.activeElement), true, 'focus back on Move storage…');
  assert.deepEqual(storage.calls, [], 'nothing was checked');
  await context.close();
});

test('the same kind may be chosen for a bucket; R2 works out its endpoint; fields are checked first', async () => {
  const { page, context, storage } = await openStorage({ summary: 'r2' });
  const drawer = await openDrawer(page);
  const r2 = drawer.getByRole('radio', { name: /Cloudflare R2/ });
  assert.equal(await r2.isDisabled(), false, 'another R2 bucket may be chosen');
  await r2.check();
  await drawer.getByTestId('check-connection').click();
  assert.equal(await field(drawer, 'Account ID').getAttribute('aria-invalid'), 'true');
  assert.deepEqual(storage.calls, [], 'an incomplete draft is not sent');
  await field(drawer, 'Account ID').fill('4b1d9c07a2e5f86d31c0b9e7d4a2f1e9');
  assert.match(
    await text(drawer.getByTestId('move-derived')),
    /4b1d9c07a2e5f86d31c0b9e7d4a2f1e9\.r2\.cloudflarestorage\.com/,
  );
  assert.match(await text(drawer.getByTestId('move-derived')), /auto, set by R2/);
  await context.close();
});

test('a passing check opens Continue, a changed field closes it; then the honest next-update state', async () => {
  const { page, context, storage, bodies } = await openStorage({ summary: 'local', check: 'pass' });
  const drawer = await openDrawer(page);
  await fillR2(drawer);
  await drawer.getByTestId('check-connection').click();
  const result = drawer.locator('[data-testid="target-check"][data-outcome="pass"]');
  await result.waitFor();
  assert.match(await text(result), /Connection works/);
  assert.match(await text(result), /Checked 10:31 with LEARN2_R2_KEY_ID/);
  assert.deepEqual(storage.calls, [
    {
      site: 'learn',
      target: {
        kind: 'r2',
        accountId: '4b1d9c07a2e5f86d31c0b9e7d4a2f1e9',
        bucket: 'foliwake-learn2',
        keyIdEnv: 'LEARN2_R2_KEY_ID',
        secretEnv: 'LEARN2_R2_SECRET',
      },
    },
  ]);
  const go = drawer.getByTestId('move-continue');
  assert.equal(await go.getAttribute('aria-disabled'), null);
  await field(drawer, 'Bucket').fill('foliwake-learn3');
  assert.equal(await go.getAttribute('aria-disabled'), 'true', 'a pass counts for the fields it checked');
  await drawer.getByTestId('target-check-stale').waitFor();
  await field(drawer, 'Bucket').fill('foliwake-learn2');
  await go.click();
  const next = drawer.getByTestId('move-next-update');
  await next.waitFor();
  assert.match(await text(next), /The move itself arrives in the next update/);
  assert.match(await text(next), /Nothing was changed\. learn still uses this server’s disk/);
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'move-next-title');
  assert.match(await text(drawer.getByTestId('move-steps')), /What moves/);
  const buttons = (await drawer.getByRole('button').allInnerTexts()).map((b) => b.trim()).filter(Boolean);
  assert.deepEqual(buttons.sort(), ['Back', 'Close'], 'no button that pretends to move');
  await drawer.getByRole('button', { name: 'Back' }).click();
  await drawer.getByTestId('move-step-where').waitFor();
  await assertNoSecret(page, bodies);
  await context.close();
});

test('a refused delete names the permission and the test file left behind', async () => {
  const { page, context } = await openStorage({ summary: 'local', check: 'denied' });
  const drawer = await openDrawer(page);
  await fillR2(drawer);
  await drawer.getByTestId('check-connection').click();
  const result = drawer.getByRole('alert').and(drawer.locator('[data-outcome="permission"]'));
  await result.waitFor();
  const shown = await text(result);
  assert.match(shown, /The key can’t delete files/);
  assert.match(shown, /Failed:\s+The key may not delete files/);
  assert.match(shown, /R2 answered 403 AccessDenied\./);
  assert.match(shown, /To fix: In Cloudflare, give this API token Object Read & Write on foliwake-learn2/);
  assert.match(shown, /_probe\/admin-7f3c\/check\.txt/);
  assert.equal(await text(drawer.getByTestId('move-why-not')), 'Fix the problem, then check again.');
  await context.close();
});

test('a variable that is not set marks its field and says where to set it and to restart', async () => {
  const { page, context } = await openStorage({ summary: 'local', check: 'missing' });
  const drawer = await openDrawer(page);
  await fillR2(drawer);
  await drawer.getByTestId('check-connection').click();
  const result = drawer.locator('[data-outcome="missing"]');
  await result.waitFor();
  assert.match(await text(result), /LEARN2_R2_SECRET is not set on this server/);
  assert.match(await text(result), /\.env file next to docker-compose\.yml\), restart Foliwake/);
  assert.match(await text(result), /Nothing was written/);
  const secret = field(drawer, 'Secret variable');
  assert.equal(await secret.getAttribute('aria-invalid'), 'true');
  const describedBy = await secret.getAttribute('aria-describedby');
  assert.match(await page.locator(`[id="${describedBy}"]`).innerText(), /Not set on this server/);
  assert.equal(await field(drawer, 'Key ID variable').getAttribute('aria-invalid'), null);
  await context.close();
});

test('a bucket that holds files, another site’s bucket and the same storage are refused in words', async () => {
  const { page, context, storage } = await openStorage({ summary: 'local', check: 'notEmpty' });
  const drawer = await openDrawer(page);
  await fillR2(drawer);
  const outcome = async (name, pattern) => {
    storage.check = name;
    await drawer.getByTestId('check-connection').click();
    await drawer.getByRole('alert').filter({ hasText: pattern }).waitFor();
  };
  await outcome('notEmpty', /The bucket already holds files[\s\S]*Choose an empty bucket/);
  await outcome('foreign', /The bucket holds another Foliwake site[\s\S]*every site needs its own/);
  await outcome('same', /This is the storage the site uses now[\s\S]*already uses this storage/);
  assert.equal(await drawer.getByTestId('move-continue').getAttribute('aria-disabled'), 'true');
  await context.close();
});

test('moving to this server’s disk: no fields, and the check compares free space', async () => {
  const { page, context, storage } = await openStorage({ summary: 'r2', check: 'localPass' });
  const drawer = await openDrawer(page);
  await drawer.getByRole('radio', { name: /This server’s disk/ }).check();
  assert.match(await text(drawer.getByTestId('move-fields')), /Nothing to fill in, and no keys/);
  assert.equal(await drawer.getByRole('textbox').count(), 0);
  await drawer.getByTestId('check-connection').click();
  const result = drawer.locator('[data-outcome="pass"]');
  await result.waitFor();
  assert.match(await text(result), /Ready to receive learn/);
  assert.match(await text(result), /38 GB free; learn needs about 2\.4 GB/);
  assert.deepEqual(storage.calls[0].target, { kind: 'local' });
  await context.close();
});

test('on a phone the drawer fills the screen and nothing scrolls sideways', async () => {
  const { page, context } = await openStorage({ summary: 'r2', check: 'denied' }, { width: 390, height: 844 });
  const overflow = () => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  assert.ok((await overflow()) <= 0, 'the summary fits');
  const drawer = await openDrawer(page);
  await fillR2(drawer);
  await drawer.getByTestId('check-connection').click();
  await drawer.locator('[data-outcome="permission"]').waitFor();
  const box = await drawer.boundingBox();
  assert.equal(Math.round(box.width), 390, 'full width');
  assert.ok(box.height >= 840, 'full height');
  const wide = await drawer.evaluate(
    (d) => [...d.querySelectorAll('*')].filter((el) => el.getBoundingClientRect().right > window.innerWidth + 1).length,
  );
  assert.equal(wide, 0, 'nothing inside the drawer reaches past the screen');
  const foot = await drawer.locator('[data-slot="drawer-footer"]').boundingBox();
  assert.ok(foot.y + foot.height <= 844 + 1, 'the footer stays in view');
  await context.close();
});

test('a key that is not accepted, too little disk space and a refused field each say what to do', async () => {
  const { page, context, storage } = await openStorage({ summary: 'r2', check: 'badKey' });
  const drawer = await openDrawer(page);
  await fillR2(drawer);
  await drawer.getByTestId('check-connection').click();
  const badKey = drawer.locator('[data-outcome="bad-key"]');
  await badKey.waitFor();
  assert.match(await text(badKey), /The key was not accepted/);
  assert.match(await text(badKey), /R2 answered 403 InvalidAccessKeyId\./);
  assert.match(await text(badKey), /values of LEARN2_R2_KEY_ID and LEARN2_R2_SECRET on the server were refused/);

  storage.check = 'invalid';
  await drawer.getByTestId('check-connection').click();
  await drawer.locator('[data-outcome="refused"]').filter({ hasText: 'Some fields are not right' }).waitFor();
  const keyId = field(drawer, 'Key ID variable');
  assert.equal(await keyId.getAttribute('aria-invalid'), 'true', 'core’s field problem marks the field');
  const describedBy = await keyId.getAttribute('aria-describedby');
  assert.match(await page.locator(`[id="${describedBy.split(' ').at(-1)}"]`).innerText(), /cannot use this variable/);

  storage.check = 'localNoSpace';
  await drawer.getByRole('radio', { name: /This server’s disk/ }).check();
  await drawer.getByTestId('check-connection').click();
  const space = drawer.locator('[data-outcome="space"]');
  await space.waitFor();
  assert.match(await text(space), /Not enough free disk space/);
  assert.match(await text(space), /Free up space on the server’s disk, or choose a bucket instead/);
  assert.equal(await drawer.getByTestId('move-continue').getAttribute('aria-disabled'), 'true');
  await context.close();
});

test('through the fixture’s own procedures, with key values set, no value reaches the browser', async () => {
  const { page, context, bodies } = await openStorage({ fixture: true });
  assert.match(await text(page.getByTestId('storage-facts')), /LEARN_R2_ACCESS_KEY_ID[\s\S]*Both set on the server/);
  await page.getByTestId('storage-check-now').click();
  await page.getByRole('button', { name: 'Write and delete test files' }).click();
  await page.getByTestId('storage-check-result').and(page.locator('[data-ok="true"]')).waitFor();
  const drawer = await openDrawer(page);
  await fillR2(drawer);
  await field(drawer, 'Key ID variable').fill('LEARN_R2_ACCESS_KEY_ID');
  await field(drawer, 'Secret variable').fill('LEARN_R2_SECRET_ACCESS_KEY');
  await drawer.getByTestId('check-connection').click();
  await drawer.locator('[data-outcome="pass"]').waitFor();
  await field(drawer, 'Secret variable').fill('LEARN_R2_SECRET_NOT_SET');
  await drawer.getByTestId('check-connection').click();
  await drawer.locator('[data-outcome="missing"]').waitFor();
  const answers = bodies.filter((body) => body.includes('"steps"') || body.includes('"details"'));
  assert.ok(answers.length >= 4, 'summary, Check now and two target checks were answered by the fixture');
  await assertNoSecret(page, bodies);
  await context.close();
});

test('a real organisation admin never reaches the Storage tab, and the owner’s parts refuse it', async () => {
  const { page, context, bodies } = await recordedPage({ width: 1280, height: 900 });
  await page.goto(server.orgAdminLoginUrl);
  await page.getByTestId('account-button').waitFor();
  await page.evaluate(() => (window.location.hash = '#/sites/learn/settings/storage'));
  await page.waitForTimeout(500);
  const main = await page.locator('body').innerText();
  for (const ownerOnly of ['Move storage…', 'Reset storage', 'Connection settings', 'Check now', 'Save storage']) {
    assert.ok(!main.includes(ownerOnly), `${ownerOnly} is not offered to an organisation admin`);
  }
  assert.equal(await page.getByTestId('storage-summary').count(), 0);
  assert.ok(!bodies.some((body) => body.includes('"configFile"')), 'the installation’s project was never sent');
  const answers = await page.evaluate(async () => {
    const { csrf } = await (await fetch('/api/session')).json();
    const post = (url, body) =>
      fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Foliwake-CSRF': csrf },
        body: JSON.stringify(body),
      }).then(async (r) => [r.status, await r.json()]);
    const input = encodeURIComponent(JSON.stringify({ site: 'learn' }));
    const summary = await (await fetch(`/api/rpc/sites.storageSummary?input=${input}`)).json();
    return {
      access: await post('/api/sites/learn/checks/storage-access', {}),
      checkNow: await post('/api/rpc/sites.checkStorage', { site: 'learn' }),
      target: await post('/api/rpc/sites.checkStorageTarget', { site: 'learn', target: { kind: 'local' } }),
      summary: summary.result.data,
    };
  });
  assert.deepEqual([answers.access[0], answers.access[1].error.code], [403, 'INSTALLATION_REQUIRED']);
  assert.equal(answers.checkNow[1].error.data.coreError.code, 'INSTALLATION_REQUIRED');
  assert.equal(answers.target[1].error.data.coreError.code, 'INSTALLATION_REQUIRED');
  assert.equal(answers.summary.details, 'hidden');
  assert.equal(answers.summary.canMove, false);
  for (const key of ['bucket', 'endpoint', 'accountId', 'keyIdEnv', 'secretEnv', 'folder']) {
    assert.equal(answers.summary[key], undefined, `${key} is not told to an organisation admin`);
  }
  await assertNoSecret(page, bodies);
  await context.close();
});

test('no page errors', () => {
  assert.deepEqual(problems, []);
});
