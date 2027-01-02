// What an author sees of a page with closed blocks: a preview with a password shows the full version, or the guest's on
// request; without a password it shows the public one only. The comparison has both texts and the right.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, test } from 'node:test';

import { compareStoredPage } from '../../dist/admin/compare.js';
import { createBranchManager } from '../../dist/branches/index.js';
import { blobKey } from '../../dist/publish/records.js';
import { GOLD, preparedCode, siteYaml } from './closed-pages.js';
import { NEXT, SECRETS, clubSite, entryOf, preview, previewEntry, reviewed, write } from './club-site.js';
import { nodeOrigin } from './delivery-origins.js';
import { cleanupAll, dbIn, git } from './helpers.js';
import { done } from './settings-listener.js';
import { releaseOnCode } from './test-readers.js';

after(cleanupAll);

const ADDRESSES = ['/quiz', '/quiz.plain.html'];
const TOKEN = 'a-preview-token-of-the-tests-0123456789';
const author = { Authorization: `Basic ${Buffer.from(`preview:${TOKEN}`).toString('base64')}` };
const isFull = ({ text }) => SECRETS.some((secret) => text.includes(secret));

/** The club's site with the quiz page live; a changed explanation waits in the preview. */
async function previewedClub(t) {
  const site = await clubSite(t);
  await write(site, {});
  await reviewed(site, await preview(site));
  await write(site, { text: NEXT });
  return { ...site, id: await preview(site) };
}

const previewOrigin = (t, { store }, authToken = TOKEN) =>
  nodeOrigin(t, store, { channel: 'preview', liveUrl: null, authToken });

test('a preview with a password shows the full version, and the guest’s with `?version=public`', async (t) => {
  const { ask } = await previewOrigin(t, await previewedClub(t));
  for (const address of ADDRESSES) {
    assert.equal((await ask(address)).status, 401);
    const full = await ask(address, { headers: author });
    assert.match(full.text, /SecretTwo/);
    assert.doesNotMatch(full.text, /Members see why/);
    const guest = await ask(`${address}?version=public`, { headers: author });
    assert.ok(!isFull(guest), address);
    assert.match(guest.text, /Members see why/);
    for (const answer of [full, guest]) assert.equal(answer.headers.get('cache-control'), 'no-store, private');
  }
});

test('each version has a validator of its own, and one never confirms the other', async (t) => {
  const { ask } = await previewOrigin(t, await previewedClub(t));
  for (const address of ADDRESSES) {
    const addressOf = { full: address, public: `${address}?version=public` };
    const etags = {};
    for (const [name, at] of Object.entries(addressOf)) {
      etags[name] = (await ask(at, { headers: author })).headers.get('etag');
      const again = await ask(at, { headers: { ...author, 'If-None-Match': etags[name] } });
      assert.equal(again.status, 304);
    }
    assert.notEqual(etags.full, etags.public);
    const crossed = await ask(addressOf.public, { headers: { ...author, 'If-None-Match': etags.full } });
    assert.equal(crossed.status, 200);
    assert.ok(!isFull(crossed));
  }
});

/** A quiz page whose two versions say the same: one block for the members and one for everybody else, with one text. */
const SAME_TWICE = `---
id: quiz
path: /quiz
title: Camera quiz
authoring: blocks-v3
---

# Camera quiz

:::note {access=club.read}

One text for all.

:::

:::note {access=!club.read}

One text for all.

:::
`;

test('versions with the same bytes have validators of their own too', async (t) => {
  const site = await clubSite(t);
  await writeFile(path.join(site.ws, 'content', 'quiz.md'), SAME_TWICE);
  await preview(site);
  const { body, full } = await previewEntry(site);
  assert.equal(full.body, body);
  const { ask } = await previewOrigin(t, site);
  for (const address of ADDRESSES) {
    const [whole, guest] = [address, `${address}?version=public`];
    const etagOf = async (at) => (await ask(at, { headers: author })).headers.get('etag');
    const etag = await etagOf(whole);
    assert.notEqual(await etagOf(guest), etag, address);
    const conditional = { headers: { ...author, 'If-None-Match': etag } };
    assert.deepEqual([(await ask(whole, conditional)).status, (await ask(guest, conditional)).status], [304, 200]);
  }
});

test('a preview without a password shows the public version only, whatever the address asks for', async (t) => {
  const site = await previewedClub(t);
  for (const token of [null, '']) {
    const { ask } = await previewOrigin(t, site, token);
    const headers = token === '' ? { Authorization: `Basic ${Buffer.from('preview:').toString('base64')}` } : {};
    for (const address of [...ADDRESSES, '/quiz?version=full', '/quiz.plain.html?version=full']) {
      const answer = await ask(address, { headers });
      assert.equal(answer.status, 200, address);
      assert.ok(!isFull(answer), address);
      assert.match(answer.text, /Members see why/);
    }
    const markdown = await ask('/quiz.md', { headers });
    assert.deepEqual([markdown.status, markdown.headers.get('x-markdown-unavailable')], [404, 'closed-blocks']);
    assert.ok(!isFull(markdown));
  }
});

test('the Markdown of a closed page is served by a preview with a password', async (t) => {
  const { ask } = await previewOrigin(t, await previewedClub(t));
  const answer = await ask('/quiz.md', { headers: author });
  assert.equal(answer.status, 200);
  assert.match(answer.text, /SecretTwo/);
  assert.match(answer.text, /:::explanation \{access=club\.read\}/);
});

test('a page without closed blocks has the same preview with `?version=public` and without', async (t) => {
  const { ask } = await previewOrigin(t, await previewedClub(t));
  for (const address of ['/', '/index.plain.html']) {
    const [plain, asked] = [address, `${address}?version=public`].map((at) => ask(at, { headers: author }));
    const facts = ({ status, text, headers }) => [status, text, headers.get('etag')];
    assert.deepEqual(facts(await asked), facts(await plain));
  }
});

test('the author’s preview is 409 on code without the right; a branch with it shows both versions', async (t) => {
  const site = await previewedClub(t);
  const branches = await createBranchManager({
    store: site.store,
    dbPath: dbIn(site.ws),
    defaultBranch: 'main',
    settingsDelivery: async () => null,
  });
  t.after(() => branches.close());
  const sourceRevision = `git:${git(site.ws, 'rev-parse', 'HEAD')}`;
  done(await branches.select({ branch: 'club', codeRelease: site.codeRelease, sourceRevision, requestedBy: 'test' }));
  const { ask } = await previewOrigin(t, site);
  const onBranch = { headers: { ...author, Host: 'club.localhost' } };
  const other = await preparedCode(site, siteYaml(GOLD, 'sitemap: true\n'));
  await releaseOnCode(site.store, other, 'preview');
  for (const address of ADDRESSES) {
    for (const at of [address, `${address}?version=public`]) {
      const refused = await ask(at, { headers: author });
      assert.equal(refused.status, 409, at);
      assert.ok(!isFull(refused));
    }
    assert.ok(isFull(await ask(address, onBranch)), address);
    assert.ok(!isFull(await ask(`${address}?version=public`, onBranch)), address);
  }
});

test('the comparison has the public text, the full text and the right of each side', async (t) => {
  const site = await previewedClub(t);
  const { live, preview: prepared, same } = await compareStoredPage(site.store, 'quiz', site.id);
  assert.equal(same, false);
  assert.equal(live.text, prepared.text, 'nothing changes for a guest');
  assert.match(live.text, /Members see why/);
  for (const { text, title, description } of [live, prepared]) {
    for (const secret of SECRETS) assert.ok(!`${text}${title}${description}`.includes(secret));
  }
  assert.deepEqual([live.full.right, prepared.full.right], ['club.read', 'club.read']);
  assert.match(live.full.text, /SecretTitle[\s\S]*SecretOne/);
  assert.match(prepared.full.text, /SecretTitle[\s\S]*SecretTwo/);
  assert.equal(live.full.truncated, false);
});

test('the comparison shows a right that changes, and a page that has one version has no `full`', async (t) => {
  const site = await previewedClub(t);
  await write(site, { right: GOLD, text: NEXT });
  const gold = await preparedCode(site, siteYaml(GOLD, 'sitemap: true\n'));
  done(await site.publisher.prepareMigration({ codeRelease: gold }));
  const { live, preview: prepared } = await compareStoredPage(site.store, 'quiz', null);
  assert.deepEqual([live.full.right, prepared.full.right], ['club.read', 'club.gold']);
  const home = await compareStoredPage(site.store, 'home', null);
  for (const side of [home.live, home.preview]) assert.equal(Object.hasOwn(side, 'full'), false);
});

test('a comparison whose full version is missing from storage is refused, not shown half', async (t) => {
  const site = await previewedClub(t);
  const missing = blobKey((await entryOf(site)).full.body);
  const store = { ...site.store, get: async (key) => (key === missing ? { status: 'missing' } : site.store.get(key)) };
  await assert.rejects(compareStoredPage(store, 'quiz', null), { code: 'INTEGRITY', message: /missing from storage/ });
});
