// `foliwake dev` watching a site with the setting `collections` (server/dev-collections.ts): an edit of a table, of a
// collection file or a deleted table checks the pages again; with `--watch` open pages get a reload event, also for
// a table outside the code root, named without its local path. An interval of 0 turns the polling off.
import assert from 'node:assert/strict';
import { mkdtemp, rename, rm } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { watchCollections } from '../../dist/server/dev-collections.js';
import { writeSiteConfig } from '../helpers/site-config.js';
import { EVENTS, FILES, T, collection, serve, until, writeFiles } from './dev-collections-site.js';
import { createWorkspace, get } from './helpers.js';

const LIVE = { liveReload: { debounceMs: 100, codePollingIntervalMs: 100 }, rescanIntervalMs: 100 };

/** The reload events of an open event stream (/_dev/events), as parsed JSON. */
function reloads(origin) {
  const events = [];
  const request = http.get(`${origin}/_dev/events`, (res) => {
    let buffer = '';
    res.setEncoding('utf8');
    res.on('data', (chunk) => {
      buffer += chunk;
      for (let at = buffer.indexOf('\n\n'); at >= 0; at = buffer.indexOf('\n\n')) {
        const block = buffer.slice(0, at);
        buffer = buffer.slice(at + 2);
        const data = /^data: (.*)$/m.exec(block)?.[1];
        if (/^event: reload$/m.test(block) && data) events.push(JSON.parse(data));
      }
    });
    res.on('error', () => {});
  });
  request.on('error', () => {});
  return { events, ready: new Promise((resolve) => request.once('response', resolve)), close: () => request.destroy() };
}

const named = (stream, file) => stream.events.find((event) => event.files.includes(file));

describe('collections in dev, watching', () => {
  let workspace;
  let outside;
  let site;

  before(async () => {
    workspace = await createWorkspace();
    outside = await mkdtemp(path.join(os.tmpdir(), 'foliwake-dev-tables-'));
    await writeFiles(workspace.cwd, { ...FILES, 'collections/places.json': collection('event', 'places', 'far') });
    await writeFiles(outside, { 'data/places.json': EVENTS });
    const far = { id: 'far', plugin: 'local-markdown', owns: ['/far'], settings: { root: outside } };
    const content = {
      id: 'content',
      plugin: 'local-markdown',
      owns: ['=/', '/help', '/questions', '/history'],
      settings: { root: './content' },
    };
    site = (await writeSiteConfig(workspace.cwd, { collections: {}, sources: [content, far] })).config;
  });

  after(async () => {
    await workspace.remove();
    await rm(outside, { recursive: true, force: true });
  });

  test('without --watch: an edit of a table or of a collection file is checked and printed', T, async () => {
    const app = await serve(site, { watch: true, rescanIntervalMs: 100 });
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

  test(
    'with --watch: open pages reload after a table edit, a deleted table and a table outside the code',
    T,
    async () => {
      const app = await serve(site, LIVE);
      const stream = reloads(app.origin);
      try {
        await stream.ready;
        await workspace.write('content/data/events.json', JSON.stringify(EVENTS.slice(0, 1)));
        await until(() => named(stream, 'content/data/events.json'), 'the reload of the table edit');
        assert.match(JSON.stringify(named(stream, 'content/data/events.json').problems), /ENTITY_UNKNOWN/);

        await rm(workspace.file('content/data/events.json'));
        await until(() => stream.events.length >= 2, 'the reload of the deleted table');
        assert.deepEqual(stream.events[1].files, ['content/data/events.json']);
        assert.equal((await get(app.origin, '/history')).status, 500, 'a page of a deleted table has an error');

        await writeFiles(outside, { 'data/places.json': EVENTS.slice(1) });
        await until(() => named(stream, 'places.json'), 'the reload of the table outside the code root');
        assert.ok(!JSON.stringify(stream.events).includes(outside), 'no local path in an event');
      } finally {
        stream.close();
        await workspace.write('content/data/events.json', JSON.stringify(EVENTS));
        await app.close();
      }
    },
  );

  test('a source folder gone while a collection file changes is watched again once it is back', T, async () => {
    const app = await serve(site, LIVE);
    const stream = reloads(app.origin);
    const naming = (file) => stream.events.filter((event) => event.files.includes(file)).length;
    try {
      await stream.ready;
      await rename(outside, `${outside}-away`);
      await until(() => naming('places.json') >= 1, 'the reload of the folder that went away');
      const config = collection('event', 'places', 'far');
      await workspace.write('collections/places.json', JSON.stringify(config, null, 2)); // a new signature
      await until(() => naming('collections/places.json') >= 1, 'the reload of the collection edit');
      await rename(`${outside}-away`, outside);
      await until(() => naming('places.json') >= 2, 'the reload of the folder that came back');
      await writeFiles(outside, { 'data/places.json': EVENTS });
      await until(() => naming('places.json') >= 3, 'the reload of the table edit after the return');
    } finally {
      stream.close();
      await rename(`${outside}-away`, outside).catch(() => {});
      await workspace.write('collections/places.json', JSON.stringify(collection('event', 'places', 'far')));
      await app.close();
    }
  });

  test('an interval of 0 turns the polling off; a shorter one is raised, a negative one refused', T, async () => {
    let listed = 0;
    const collections = { entities: async () => null, files: async () => (listed++, []) };
    const watch = { codeRoot: workspace.cwd, onChange: () => {}, onError: () => {} };
    const off = await watchCollections(collections, { ...watch, intervalMs: 0 });
    await new Promise((resolve) => setTimeout(resolve, 150));
    off();
    assert.equal(listed, 0, 'nothing is listed with polling off');
    const fast = await watchCollections(collections, { ...watch, intervalMs: 1 });
    await new Promise((resolve) => setTimeout(resolve, 250));
    fast();
    assert.ok(listed <= 4, `at most one listing per 100 ms (${listed})`);
    await assert.rejects(watchCollections(collections, { ...watch, intervalMs: -1 }), TypeError);
  });
});
