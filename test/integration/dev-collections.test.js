// `foliwake dev` on a site with the setting `collections` resolves references as `page check` does
// (collections/local-entities.ts): the working folder's tables, the display, the code pictures served at their
// release path, and the same page problems, P6 included. With watching, an edit of a table or of a collection file
// re-checks the pages. Without the setting nothing changes.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { promisify } from 'node:util';

import { devCollections } from '../../dist/collections/local-entities.js';
import { startDevServer } from '../../dist/server/server.js';
import { writeSiteConfig } from '../helpers/site-config.js';
import { PROJECT_ROOT, createWorkspace, get } from './helpers.js';

const T = { timeout: 60_000 };
const run = promisify(execFile);
const CLI = path.join(PROJECT_ROOT, 'src/cli/foliwake.js');
const SECRET_ENV = 'FOLIWAKE_TEST_DEV_COLLECTIONS_TOKEN';
const SECRET = 'dev-collections-secret-4711';

const EVENT = {
  schema: 'foliwake-model/1',
  key: 'id',
  fields: [
    { name: 'id', type: 'string', public: true },
    { name: 'title', type: 'string', required: true, public: true },
  ],
  display: { label: 'title' },
};

const MARK = {
  schema: 'foliwake-model/1',
  key: 'code',
  fields: [
    { name: 'code', type: 'string', public: true },
    { name: 'image', type: 'file', kinds: ['image'], from: 'code', public: true },
    { name: 'name', type: 'string', public: true },
  ],
  display: { image: 'image', alt: 'name' },
};

const collection = (model, table) => ({
  schema: 'foliwake-collection/1',
  model,
  from: { source: 'content', path: `data/${table}.json` },
  rows: { acknowledge: `every row of ${table} is public` },
});

const EVENTS = [
  { id: 'qld-1859', title: 'Queensland' },
  { id: 'nsw-1788', title: 'New South Wales' },
];

const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><circle cx="5" cy="5" r="4"/></svg>\n';
const BODY = 'See [the north](events:qld-1859), then `events:nsw-1788`. Stop at `marks:round`.';
const PAGE = `---\nid: history\npath: /history\ntitle: History\n---\n\n# History\n\n${BODY}\n`;

const FILES = {
  'models/event.json': EVENT,
  'models/mark.json': MARK,
  'collections/events.json': collection('event', 'events'),
  'collections/marks.json': collection('mark', 'marks'),
  'collections/marks/round.svg': SVG,
  'content/data/events.json': EVENTS,
  'content/data/marks.json': [{ code: 'round', image: 'round.svg', name: 'A round mark' }],
  'content/history.md': PAGE,
};

async function writeFiles(workspace, files) {
  for (const [file, value] of Object.entries(files)) {
    await mkdir(path.dirname(workspace.file(file)), { recursive: true });
    await workspace.write(file, typeof value === 'string' ? value : JSON.stringify(value));
  }
}

/** A dev server of the workspace; `collections` as `foliwake dev` makes them from the site's configuration. */
async function serve(workspace, site, options = {}) {
  const logs = [];
  const collections = devCollections(site);
  const server = await startDevServer({
    cwd: workspace.cwd,
    port: 0,
    log: (text) => logs.push(text),
    collections,
    ...options,
  });
  const { address, port } = server.address();
  const close = () => new Promise((resolve) => server.close(resolve));
  return { origin: `http://${address}:${port}`, logs, close };
}

async function check(cwd, file) {
  try {
    return (await run(process.execPath, [CLI, 'page', 'check', '--config', file], { cwd })).stdout;
  } catch (error) {
    return error.stdout;
  }
}

async function until(condition, what) {
  const deadline = Date.now() + 15_000;
  while (!condition()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

describe('collections in dev', () => {
  let workspace;
  let on;
  let off;

  before(async () => {
    process.env[SECRET_ENV] = SECRET;
    workspace = await createWorkspace();
    await writeFiles(workspace, FILES);
    off = await writeSiteConfig(workspace.cwd);
    on = await writeSiteConfig(workspace.cwd, { collections: {}, previewTokenEnv: SECRET_ENV });
  });

  after(async () => {
    delete process.env[SECRET_ENV];
    await workspace.remove();
  });

  test('both reference forms and a code picture resolve against the working tables', T, async () => {
    const app = await serve(workspace, on.config);
    try {
      const page = await get(app.origin, '/history');
      const html = await page.text();
      assert.equal(page.status, 200, html);
      assert.match(html, /data-ref="events:qld-1859"[^>]*>the north</);
      assert.match(html, /data-ref="events:nsw-1788"[^>]*>New South Wales</);
      assert.match(html, /<img class="ref ref-marks" data-ref="marks:round" src="\/collections\/marks\/round\.svg"/);
      const picture = await get(app.origin, '/collections/marks/round.svg');
      assert.equal(picture.status, 200);
      assert.equal(picture.headers.get('content-type'), 'image/svg+xml');
      assert.match(picture.headers.get('content-security-policy'), /sandbox/);
      assert.equal(await picture.text(), SVG);
      assert.equal((await get(app.origin, '/collections/events.json')).status, 404, 'only pictures are served');
    } finally {
      await app.close();
    }
  });

  test('an unknown key and a credential in a row are the problems page check reports', T, async () => {
    await workspace.write('content/history.md', PAGE.replace('nsw-1788', 'vic-1851'));
    const app = await serve(workspace, on.config);
    try {
      const unknown = await get(app.origin, '/history');
      assert.equal(unknown.status, 500);
      assert.match(await unknown.text(), /ENTITY_UNKNOWN/);
      assert.match(await check(workspace.cwd, on.file), /error ENTITY_UNKNOWN/);

      await workspace.write('content/history.md', PAGE);
      await workspace.write('content/data/events.json', JSON.stringify([...EVENTS, { id: 'x', title: SECRET }]));
      const leaked = await get(app.origin, '/history');
      const html = await leaked.text();
      assert.equal(leaked.status, 500);
      assert.match(html, /COLLECTION_SECRET/);
      assert.ok(!html.includes(SECRET), 'the value is never shown');
      assert.match(await check(workspace.cwd, on.file), /COLLECTION_SECRET/);
    } finally {
      await workspace.write('content/history.md', PAGE);
      await workspace.write('content/data/events.json', JSON.stringify(EVENTS));
      await app.close();
    }
  });

  test('watching: an edit of a table or of a collection file checks the pages again', T, async () => {
    const app = await serve(workspace, on.config, { watch: true, rescanIntervalMs: 50 });
    try {
      await get(app.origin, '/history');
      await until(() => app.logs.some((line) => line.includes('content OK')), 'the first check');
      await workspace.write('content/data/events.json', JSON.stringify(EVENTS.slice(0, 1)));
      await until(() => app.logs.some((line) => line.includes('ENTITY_UNKNOWN')), 'the table edit');
      await workspace.write('content/data/events.json', JSON.stringify(EVENTS));
      await until(() => app.logs.at(-1).includes('content OK'), 'the table restored');
      await workspace.write('collections/events.json', JSON.stringify(collection('event', 'gone')));
      await until(() => !app.logs.at(-1).includes('content OK'), 'the collection edit');
    } finally {
      await workspace.write('collections/events.json', JSON.stringify(collection('event', 'events')));
      await app.close();
    }
  });

  test('without the setting nothing changes: the link form is an unknown scheme, no picture is served', T, async () => {
    const app = await serve(workspace, off.config);
    try {
      const page = await get(app.origin, '/history');
      assert.equal(page.status, 500);
      assert.match(await page.text(), /CONTENT_URL_SCHEME/);
      assert.equal((await get(app.origin, '/collections/marks/round.svg')).status, 404);
    } finally {
      await app.close();
    }
  });
});
