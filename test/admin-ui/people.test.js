// Members in a real browser against a REAL `foliwake admin`:
// the owner invites by e-mail, the invited person signs in and enters with that
// role only, the owner changes the role and then removes the member. System
// Chrome via playwright-core, like the other browser tests.
import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import { after, before, test } from 'node:test';

import { launchBrowser } from '../helpers/browser.js';
import { folderSite, signInBrowser, startAdmin, tempProject, writeConfig } from '../admin/helpers.js';

let project;
let admin;
let browser;
const problems = [];

before(async () => {
  project = await tempProject(['alpha']);
  await writeConfig(project.file, { version: 1, listeners: { livePort: 18480, previewPort: 18481 }, sites: [folderSite('alpha')] });
  admin = await startAdmin(project.file);
  browser = await launchBrowser();
});

after(async () => {
  await browser?.close();
  await admin?.stop();
  if (project) await rm(project.dir, { recursive: true, force: true });
});

async function openPage() {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  page.on('console', (m) => {
    // Refusals the flow expects (a removed member's next calls).
    if (m.type() === 'error' && !/status of (401|403|422)/.test(m.text())) problems.push(`${m.type()}: ${m.text()}`);
  });
  return page;
}

const row = (page, email) => page.locator(`[data-testid="members"] tr[data-email="${email}"]`);

/** Waits until the account menu names exactly this role (it says the role once, there). */
async function headerRole(page, role) {
  const menu = page.locator('#account-menu');
  if (!(await menu.isVisible())) await page.getByTestId('account-button').click();
  await menu.getByTestId('session-role').filter({ hasText: new RegExp(`^${role}$`) }).waitFor();
  await page.keyboard.press('Escape');
  await menu.waitFor({ state: 'detached' });
}

/** Opens Members from the rail's installation group (on a phone, from the menu sheet). */
async function openMembers(page) {
  if (page.viewportSize().width < 768) await page.getByTestId('menu-button').click();
  const group = page.getByTestId('installation-group');
  if (!(await group.evaluate((details) => details.open))) await group.locator('summary').click();
  await page.getByTestId('nav-members').click();
}

test('invite → accept by signing in → change the role → remove', async () => {
  const owner = await openPage();
  await signInBrowser(owner, admin);
  await owner.getByRole('heading', { level: 1, name: 'Pages' }).waitFor();
  await openMembers(owner);
  await row(owner, 'owner@example.com').waitFor();
  assert.match(await row(owner, 'owner@example.com').innerText(), /you/);
  // The header names the role from the membership (org.list), after the installation authority.
  await headerRole(owner, 'Installation admin · Admin');

  // Invite a developer of the one site.
  await owner.getByTestId('invite-open').click();
  await owner.getByTestId('invite-email').fill('dev@example.com');
  await owner.getByTestId('invite-form').getByRole('radio', { name: /^Developer/ }).check();
  await owner.getByTestId('invite-form').getByTestId('narrow').check();
  await owner.getByTestId('invite-send').click();
  await owner.getByTestId('invite-sent').waitFor();
  // No mail here: an address to sign in at would not help, a link printed on the server does.
  const command = await owner.getByTestId('invite-link').innerText();
  const { origin } = new URL(owner.url());
  assert.equal(command, `foliwake account link --email dev@example.com --public-origin ${origin}`);
  await owner.locator('[data-testid="invitations"] tr[data-email="dev@example.com"]').waitFor();

  // The invited person signs in: in with that role, without the installation's screens.
  const dev = await openPage();
  await signInBrowser(dev, admin, 'dev@example.com');
  await row(dev, 'dev@example.com').waitFor();
  assert.match(await row(dev, 'dev@example.com').innerText(), /Developer[\s\S]*alpha/);
  assert.equal(await dev.getByTestId('invite-open').count(), 0, 'a developer does not invite');
  assert.equal(await dev.getByTestId('site-switcher').count(), 0, 'no installation screens');
  await headerRole(dev, 'Developer');

  // The owner sees the accepted invitation as a member and makes them admin.
  await owner.reload();
  await row(owner, 'dev@example.com').waitFor();
  assert.equal(await owner.getByTestId('invitations').count(), 0, 'the invitation was accepted: no open invitations are listed');
  await row(owner, 'dev@example.com').getByTestId('member-change').click();
  const editor = owner.getByTestId('member-editor');
  await editor.getByRole('radio', { name: /^Admin/ }).check();
  await editor.getByRole('radio', { name: /All sites/ }).check();
  await owner.getByTestId('member-save').click();
  await owner.getByTestId('people-notice').filter({ hasText: 'dev@example.com is now admin' }).waitFor();
  assert.match(await row(owner, 'dev@example.com').getByTestId('member-role').innerText(), /^Admin$/);
  await dev.reload();
  await dev.getByTestId('invite-open').waitFor(); // the new role counts at once
  await headerRole(dev, 'Admin');

  // Removed: the next visit has no organisation left.
  await row(owner, 'dev@example.com').getByTestId('member-remove').click();
  await owner.getByTestId('remove-confirm').click();
  await owner.getByTestId('people-notice').filter({ hasText: 'dev@example.com was removed' }).waitFor();
  assert.equal(await row(owner, 'dev@example.com').count(), 0);
  await dev.reload();
  await dev.getByText(/belongs to no organisation/).waitFor();

  // The last admin is not offered Remove on their own row (core refuses it too).
  await row(owner, 'owner@example.com').getByTestId('only-admin').filter({ hasText: 'The only admin' }).waitFor();
  assert.equal(await row(owner, 'owner@example.com').getByTestId('member-remove').count(), 0);
  assert.deepEqual(problems, []);
});

test('an admin who demotes themself (another full admin remains) loses the admin controls at once, without a reload', async () => {
  const owner = await openPage();
  await signInBrowser(owner, admin);
  await openMembers(owner);
  await row(owner, 'owner@example.com').waitFor();
  for (const [email, role] of [['second@example.com', 'admin'], ['waiting@example.com', 'author']]) {
    await owner.getByTestId('invite-open').click();
    await owner.getByTestId('invite-email').fill(email);
    await owner.getByTestId('invite-form').getByRole('radio', { name: new RegExp(`^${role}`, 'i') }).check();
    await owner.getByTestId('invite-send').click();
    await owner.locator(`[data-testid="invitations"] tr[data-email="${email}"]`).waitFor();
  }

  // The second admin has no installation authority: what they may manage comes from their membership only.
  const second = await openPage();
  await signInBrowser(second, admin, 'second@example.com');
  await row(second, 'second@example.com').waitFor();
  await headerRole(second, 'Admin');
  await second.locator('[data-testid="invitations"] tr[data-email="waiting@example.com"]').waitFor();
  await row(second, 'second@example.com').getByTestId('member-change').click();
  await second.getByTestId('member-editor').getByRole('radio', { name: /^Developer/ }).check();
  await second.getByTestId('member-save').click();

  await second.getByTestId('people-notice').filter({ hasText: 'second@example.com is now developer' }).waitFor();
  assert.match(await row(second, 'second@example.com').getByTestId('member-role').innerText(), /^Developer/);
  await headerRole(second, 'Developer');
  assert.equal(await row(second, 'owner@example.com').count(), 1, 'the member list is still shown');
  assert.equal(await second.getByTestId('invite-open').count(), 0, 'no invite button');
  assert.equal(await second.getByTestId('member-change').count(), 0, 'no change controls');
  assert.equal(await second.locator('[data-testid="invitations"]').count(), 0, 'the invitations are no longer shown');
  assert.equal(await second.getByTestId('people-error').count(), 0, 'a forbidden invitations read is not an error');
  assert.deepEqual(problems, []);
});

// The header never keeps a role the account no longer has. When the
// memberships cannot be read again after a change, it says the role is unknown.
test('after a self-demotion whose memberships cannot be read again, the header says the role is unknown, not Admin', async () => {
  const owner = await openPage();
  await signInBrowser(owner, admin);
  await openMembers(owner);
  await row(owner, 'owner@example.com').waitFor();
  await owner.getByTestId('invite-open').click();
  await owner.getByTestId('invite-email').fill('third@example.com');
  await owner.getByTestId('invite-form').getByRole('radio', { name: /^Admin/ }).check();
  await owner.getByTestId('invite-send').click();
  await owner.locator('[data-testid="invitations"] tr[data-email="third@example.com"]').waitFor();

  const third = await openPage();
  await signInBrowser(third, admin, 'third@example.com');
  await row(third, 'third@example.com').waitFor();
  await headerRole(third, 'Admin');
  // From now on org.list fails (the demotion itself goes through).
  await third.route(/\/api\/rpc\/org\.list/, (route) => route.fulfill({ status: 503, json: { error: { message: 'Core is restarting.' } } }));
  const before = problems.length;
  await row(third, 'third@example.com').getByTestId('member-change').click();
  await third.getByTestId('member-editor').getByRole('radio', { name: /^Developer/ }).check();
  await third.getByTestId('member-save').click();
  await headerRole(third, 'Role unknown');
  // The only console errors are the refused org.list reads this test caused.
  const caused = problems.splice(before);
  assert.ok(caused.length > 0 && caused.every((p) => /status of 503/.test(p)), caused.join('\n'));
  assert.deepEqual(problems, []);
});

// At phone width the people tables stack their rows; nothing (the actions
// included) leaves the screen.
test('at 390 px the members and invitations tables fit the screen with their actions', async () => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  await signInBrowser(page, admin);
  await openMembers(page);
  await row(page, 'owner@example.com').waitFor();
  await page.getByTestId('invite-open-phone').click();
  await page.getByTestId('invite-email').fill('phone@example.com');
  await page.getByTestId('invite-send').click();
  await page.locator('[data-testid="invitations"] tr[data-email="phone@example.com"]').waitFor();
  assert.ok((await page.evaluate(() => document.documentElement.scrollWidth)) <= 390, 'no horizontal scrolling');
  for (const action of [page.getByTestId('member-change').first(), page.getByTestId('invitation-revoke').first()]) {
    const box = await action.boundingBox();
    assert.ok(box && box.x >= 0 && box.x + box.width <= 390, `an action within the screen: ${JSON.stringify(box)}`);
  }
  await page.locator('[data-testid="invitations"] tr[data-email="phone@example.com"]').getByTestId('invitation-revoke').click();
  await page.locator('[data-testid="invitations"] tr[data-email="phone@example.com"]').waitFor({ state: 'detached' });
  await context.close();
});

test('signed-in computers: an account without CLI keys sees none', async () => {
  const page = await openPage();
  await signInBrowser(page, admin);
  await page.getByTestId('account-button').click();
  await page.getByTestId('nav-computers').click();
  await page.getByTestId('no-computers').waitFor();
});
