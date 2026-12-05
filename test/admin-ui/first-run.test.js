// The first run and the content path in a real browser against a REAL `foliwake admin` (#27): a fresh
// installation shows the first-run empty state and no error; a created site's «Project pages» says how
// pages arrive (`foliwake preview`), keeps its updates off until a push, and Overview says the same in plain
// words; the setup page shows the site-ID rules in one line and only the rule a typed ID breaks.
import assert from 'node:assert/strict';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { launchBrowser } from '../helpers/browser.js';
import { signInBrowser, sourcesSite, startAdmin, tempProject, writeConfig } from '../admin/helpers.js';

const addresses = { liveDomain: 'live.example', previewDomain: 'preview.example' };
const provisioning = {
  sitesDir: 'sites',
  stateDir: 'state',
  storage: { endpoint: 'https://s3.example', bucket: 'foliwake-{org}-{site}', createBucket: true },
};
const pushSource = {
  id: 'content',
  displayName: 'Project pages',
  plugin: 'cli-push',
  owns: ['/'],
  settings: { root: './pushed/content/current' },
};

let browser;
const problems = [];

before(async () => {
  browser = await launchBrowser();
});

after(async () => {
  await browser?.close();
});

/** A real admin on a temporary configuration, a signed-in page, and its cleanup. */
async function withDashboard(config, run) {
  const project = await tempProject(['demo']);
  await writeConfig(project.file, config);
  const admin = await startAdmin(project.file);
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  try {
    await signInBrowser(page, admin);
    await run(page, { admin, project });
  } finally {
    await context.close();
    await admin.stop();
    await rm(project.dir, { recursive: true, force: true });
  }
}

const go = (page, hash) => page.evaluate((h) => (window.location.hash = h), hash);

describe('a fresh installation', () => {
  test('no sites: the first-run empty state, no configuration error', async () => {
    await withDashboard({ version: 1, sites: [] }, async (page) => {
      await page.getByRole('heading', { level: 1, name: 'No sites yet' }).waitFor();
      assert.equal(await page.getByTestId('project-problems').count(), 0);
      assert.equal(await page.getByRole('alert').count(), 0, 'nothing on the first screen is an error');
      await page.getByRole('button', { name: 'Add your first site' }).waitFor();
      assert.equal(await page.getByTestId('first-site-cli').count(), 0, 'this server does not create sites');
    });
  });

  test('a server that creates sites also offers the command for a project folder', async () => {
    await withDashboard({ version: 1, addresses, provisioning, sites: [] }, async (page) => {
      const cli = page.getByTestId('first-site-cli');
      await cli.waitFor();
      assert.match(await cli.innerText(), /foliwake create my-site --create-site/);
      await cli.getByRole('button', { name: /^Copy the command/ }).waitFor();
      assert.equal(await page.getByTestId('project-problems').count(), 0);
    });
  });

  test('Add site: the ID rules in one line, then only the rule the typed ID breaks', async () => {
    await withDashboard({ version: 1, addresses, provisioning, sites: [] }, async (page) => {
      await page.getByRole('button', { name: 'Add your first site' }).click();
      const setup = page.getByTestId('setup-page');
      const rules = setup.getByTestId('site-id-rules');
      await rules.waitFor();
      assert.match(await rules.innerText(), /^Up to 12 characters: .* starts with a letter/);
      assert.equal(await setup.locator('[data-testid="site-id-rules"] li').count(), 0, 'no wall of rules');
      await setup.getByLabel('Site ID').fill('documentation1');
      await setup.getByText('Use at most 12 characters (now 14).').waitFor();
      await setup.getByLabel('Site ID').fill('2docs');
      await setup.getByText('Start with a lowercase letter.').waitFor();
    });
  });
});

describe('a created site before and after its first push', () => {
  const config = { version: 1, sites: [sourcesSite('demo', [pushSource])] };

  test('Sources: «Nothing sent yet» with the real command; updates wait for a push', async () => {
    await withDashboard(config, async (page, { project }) => {
      await go(page, '#/sites/demo/sources');
      const card = page.locator('article[data-source="content"]');
      const empty = card.getByTestId('push-empty-content');
      await empty.waitFor();
      assert.match(await empty.innerText(), /Nothing sent yet[\s\S]*foliwake preview/);
      assert.match(await card.getByTestId('status-content').innerText(), /Nothing sent yet/);
      const update = card.getByRole('button', { name: /^Update source preview/ });
      assert.equal(await update.isDisabled(), true);
      assert.match(await update.getAttribute('aria-describedby'), /.+/, 'the disabled button names its reason');
      const callout = page.getByTestId('update-preview-callout');
      assert.equal(await callout.getByRole('button', { name: 'Update preview' }).isDisabled(), true);
      assert.match(await callout.innerText(), /Nothing sent yet: run foliwake preview in the project folder\./);
      assert.doesNotMatch(await page.locator('main').innerText(), /source push|pushed\/content\/current/);

      const current = path.join(project.dir, 'pushed', 'content', 'current');
      await mkdir(current, { recursive: true });
      await writeFile(path.join(current, 'index.md'), '---\nid: home\npath: /\ntitle: Home\n---\n# Home\n');
      await page.reload();
      await card.getByRole('button', { name: /^Update source preview/ }).waitFor();
      assert.equal(await card.getByRole('button', { name: /^Update source preview/ }).isDisabled(), false);
      assert.equal(await card.getByTestId('push-empty-content').count(), 0);
    });
  });

  test('Overview: one plain item with the command, never the engine text', async () => {
    await withDashboard(config, async (page) => {
      await go(page, '#/sites/demo/overview');
      const item = page
        .getByTestId('overview-attention')
        .getByRole('link', { name: /^Project pages: Nothing sent yet/ });
      await item.waitFor();
      assert.match(await item.getAttribute('href'), /#\/sites\/demo\/sources\/content$/);
      assert.doesNotMatch(await page.locator('main').innerText(), /scan failed|source push/);
    });
  });
});

test('no page errors', () => {
  assert.deepEqual(problems, []);
});
