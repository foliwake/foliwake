// The shared conformance kit (foliwake/conformance) for the
// google-drive-markdown connector, loaded as an installed package. The fake
// Drive of helpers.js answers through the TEST-ONLY seam `Fixtures.fetch`
// (the kit uses it in place of op.fetch; production syncs never can).
import { loadPluginPackage, runConformance } from 'foliwake/conformance';

import { DriveTree, JPEG, PNG, ROOT, makeDrive, makeServiceAccount, page, pluginDir } from './helpers.js';

/** The fake Drive of the current fixture upstream (each setup() creates a fresh one). */
let current = null;

/** @type {import('foliwake/types/conformance').Fixtures} */
export const fixtures = {
  fetch: (url, init) => {
    if (!current) throw new Error('conformance fixture: setup() has not run');
    return current.fetch(url, init);
  },
  // listItems batches hold 200 items; the fixture's pagination is Drive's files.list
  // (listPageSize 2). session.test.js covers several listItems batches.
  paginated: false,
  invalidSettings: [
    { settings: { auth: 'service-account' }, why: 'no folderId' },
    { settings: { auth: 'service-account', folderId: ROOT, subfolder: '../up' }, why: 'subfolder escape' },
    { settings: { auth: 'service-account', folderId: ROOT, token: 'x' }, why: 'unknown key' },
  ],
  async setup() {
    const sa = makeServiceAccount();
    const tree = new DriveTree({
      'index.md': page('home', 'Home', 'Welcome.\n\n![Road](images/road.jpg)', { path: '/lessons' }),
      'basics/intro.md': page('intro', 'Intro', 'Intro text.'),
      'images/road.jpg': JPEG,
      '.obsidian/app.json': '{}',
    });
    for (let i = 0; i < 3; i += 1) tree.add(`more/page-${i}.md`, page(`more-${i}`, `More ${i}`));
    tree.listPageSize = 2;
    current = makeDrive(tree, sa);
    return {
      source: { id: 'lessons', owns: ['/lessons'], settings: { auth: 'service-account', folderId: ROOT }, credentials: { serviceAccountKey: 'FOLIWAKE_TEST_DRIVE_SA_KEY' } },
      env: { FOLIWAKE_TEST_DRIVE_SA_KEY: sa.json },
      secret: sa.key.private_key,
      // Moving a file to another folder keeps its front-matter id (identity is the id, not the path).
      rename: async () => {
        const id = tree.idOf('basics/intro.md');
        tree.files[id] = { ...tree.files[id], name: 'start.md' };
      },
      breakMedia: async () => {
        tree.trash('images/road.jpg');
        return 'home';
      },
      change: async () => {
        tree.set('images/road.jpg', PNG);
      },
      makeUnavailable: async () => {
        tree.fail = [(req) => (req.url.startsWith('https://www.googleapis.com/') ? new Response(JSON.stringify({ error: { code: 403, errors: [{ reason: 'forbidden' }] } }), { status: 403 }) : undefined)];
      },
      makeEmpty: async () => {
        for (const p of ['index.md', 'basics/intro.md', 'images/road.jpg', 'more/page-0.md', 'more/page-1.md', 'more/page-2.md']) tree.trash(p);
      },
    };
  },
};

const plugin = await loadPluginPackage(pluginDir);
runConformance({ plugin, fixtures });
