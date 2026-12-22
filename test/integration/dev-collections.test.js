// `foliwake dev` on a site with the setting `collections` resolves references as `page check` does
// (collections/local-entities.ts): the working folder's tables (or the `--content` folder's), the display, the code
// pictures served at their release path, and the same page problems, P6 included. Without the setting nothing
// changes. Watching: dev-collections-watch.test.js.
import assert from 'node:assert/strict';
import { mkdtemp, rm, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { writeSiteConfig } from '../helpers/site-config.js';
import { EVENTS, FILES, PAGE, SVG, T, check, serve, writeFiles } from './dev-collections-site.js';
import { createWorkspace, get } from './helpers.js';

const SECRET_ENV = 'FOLIWAKE_TEST_DEV_COLLECTIONS_TOKEN';
const SECRET = 'dev-collections-secret-4711';

describe('collections in dev', () => {
  let workspace;
  let outside;
  let on;
  let off;

  before(async () => {
    process.env[SECRET_ENV] = SECRET;
    workspace = await createWorkspace();
    outside = await mkdtemp(path.join(os.tmpdir(), 'foliwake-dev-collections-'));
    await writeFiles(workspace.cwd, FILES);
    off = await writeSiteConfig(workspace.cwd);
    on = await writeSiteConfig(workspace.cwd, { collections: {}, previewTokenEnv: SECRET_ENV });
  });

  after(async () => {
    delete process.env[SECRET_ENV];
    await workspace.remove();
    await rm(outside, { recursive: true, force: true });
  });

  test('both reference forms and a code picture resolve against the working tables', T, async () => {
    const app = await serve(on.config);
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
      assert.equal(picture.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(await picture.text(), SVG);
      assert.equal((await get(app.origin, '/collections/events.json')).status, 404, 'only pictures are served');
    } finally {
      await app.close();
    }
  });

  test('a picture name in capitals is served with the type and headers of its extension', T, async () => {
    await writeFiles(workspace.cwd, { 'collections/marks/Big.SVG': SVG });
    const app = await serve(on.config);
    try {
      const picture = await get(app.origin, '/collections/marks/Big.SVG');
      assert.equal(picture.status, 200);
      assert.equal(picture.headers.get('content-type'), 'image/svg+xml');
      assert.match(picture.headers.get('content-security-policy'), /sandbox/);
    } finally {
      await rm(workspace.file('collections/marks/Big.SVG'));
      await app.close();
    }
  });

  test('a link never serves a picture: not to another file, not into a linked folder', T, async () => {
    await writeFiles(outside, { 'pin.svg': SVG, 'marks/round.svg': SVG });
    await symlink(workspace.file('collections/marks.json'), workspace.file('collections/marks/json.svg'));
    await symlink(workspace.file('collections/marks/round.svg'), workspace.file('collections/marks/alias.svg'));
    await symlink(outside, workspace.file('collections/linked'));
    const app = await serve(on.config);
    try {
      for (const name of ['marks/json.svg', 'marks/alias.svg', 'linked/pin.svg']) {
        assert.equal((await get(app.origin, `/collections/${name}`)).status, 404, name);
      }
    } finally {
      for (const name of ['marks/json.svg', 'marks/alias.svg', 'linked'])
        await rm(workspace.file(`collections/${name}`));
      await app.close();
    }
  });

  test('a linked collections folder serves no picture', T, async () => {
    const linked = await createWorkspace();
    try {
      const code = Object.entries(FILES).filter(([file]) => file.startsWith('collections/'));
      const rest = Object.entries(FILES).filter(([file]) => !file.startsWith('collections/'));
      await writeFiles(linked.cwd, Object.fromEntries(rest));
      const target = path.join(outside, 'code');
      await writeFiles(
        target,
        Object.fromEntries(code.map(([file, value]) => [file.slice('collections/'.length), value])),
      );
      await symlink(target, linked.file('collections'));
      const { config } = await writeSiteConfig(linked.cwd, { collections: {} });
      const app = await serve(config);
      try {
        assert.equal((await get(app.origin, '/collections/marks/round.svg')).status, 404);
      } finally {
        await app.close();
      }
    } finally {
      await linked.remove();
    }
  });

  test('an unknown key and a credential in a row are the problems page check reports', T, async () => {
    await workspace.write('content/history.md', PAGE.replace('nsw-1788', 'vic-1851'));
    const app = await serve(on.config);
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

  test('a content folder given instead of the sources holds the tables too, in dev and in page check', T, async () => {
    const sample = path.join(outside, 'sample');
    const titles = [
      { id: 'qld-1859', title: 'Sample Queensland' },
      { id: 'nsw-1788', title: 'Sample Wales' },
    ];
    await writeFiles(sample, {
      'history.md': PAGE.replace('nsw-1788', 'vic-1851'),
      'data/events.json': [...titles, { id: 'vic-1851', title: 'Sample Victoria' }],
      'data/marks.json': FILES['content/data/marks.json'],
    });
    const app = await serve(on.config, { contentRoot: sample, contentFolder: sample });
    try {
      const page = await get(app.origin, '/history');
      const html = await page.text();
      assert.equal(page.status, 200, html);
      assert.match(html, /data-ref="events:vic-1851"[^>]*>Sample Victoria</);
      assert.doesNotMatch(html, />Queensland</);
      assert.doesNotMatch(await check(workspace.cwd, on.file, '--content', sample), /ENTITY_UNKNOWN/);
      await workspace.write('content/history.md', PAGE.replace('nsw-1788', 'vic-1851'));
      assert.match(
        await check(workspace.cwd, on.file),
        /error ENTITY_UNKNOWN/,
        'the configured folder has no vic-1851',
      );
    } finally {
      await workspace.write('content/history.md', PAGE);
      await app.close();
    }
  });

  test('without the setting nothing changes: the link form is an unknown scheme, no picture is served', T, async () => {
    const app = await serve(off.config);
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
