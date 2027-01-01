// What a person without rights on the installation reads about a page with closed blocks, through the calls behind the
// command line and the dashboard: its name, its state and its digests, and no closed text. No command and no call hands
// out the stored text of a page; the comparison of two versions is for the installation (test/publish/author-view.test.js).
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, test } from 'node:test';

import { createCaller } from '../../dist/core/index.js';
import { asRole } from '../core/helpers.js';
import { pagesTreeSite } from '../core/pages-tree-site.js';
import { NEXT, SECRETS, clubSite, entryOf, preview, reviewed, write } from './club-site.js';
import { cleanupAll } from './helpers.js';

after(cleanupAll);

/** The club's releases, a changed explanation in the preview, in the storage of a site that core reads. */
async function storedClub(t) {
  const club = await clubSite(t);
  await write(club, {});
  const first = await reviewed(club, await preview(club));
  await write(club, { text: NEXT });
  await reviewed(club, await preview(club));
  await write(club, { text: `${NEXT} Again.` });
  const prepared = await preview(club);
  const site = await pagesTreeSite();
  t.after(() => site.close());
  for (const key of club.store.keys()) {
    const { body, contentType } = await club.store.get(key);
    await site.acme.store.putCreateOnly(key, body, contentType);
  }
  return { ...site, first, prepared, full: (await entryOf(club)).full };
}

test('an author and a key of a build read that the page changed, and nothing of its closed text', async (t) => {
  const { runtime, first, prepared, full } = await storedClub(t);
  const site = 'acme';
  for (const role of ['author', 'ci']) {
    const core = createCaller(runtime, { grant: asRole('acme', role) });
    const reads = {
      tree: () => core.pages.tree({ site, path: '/' }),
      list: () => core.pages.list({ site }),
      search: () => core.pages.search({ site, q: 'Secret' }),
      changes: () => core.channels.changes({ site, preview: prepared, detail: true }),
      rollback: () => core.channels.rollbackChanges({ site, to: first }),
      access: () => core.sites.access({ site }),
    };
    const answers = {};
    for (const [name, read] of Object.entries(reads)) {
      answers[name] = JSON.stringify(await read());
      for (const secret of SECRETS) assert.ok(!answers[name].includes(secret), `${role} ${name}: ${secret}`);
    }
    assert.match(answers.tree, /"id":"quiz"/, role);
    assert.ok(!answers.search.includes('Camera quiz'), 'a closed word finds no page');
    await assert.rejects(core.sites.storageGraph({ site, pages: [{ id: 'quiz' }] }), { code: 'FORBIDDEN' }, role);
  }
  assert.equal(full.right, 'club.read');
});
