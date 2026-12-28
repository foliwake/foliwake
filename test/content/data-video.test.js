// A video beside the page (`[Watch](./clips/turn.mp4)`) on a site that names the kind in `files.allow`: a data link
// like that of a recording, checked whole, and sent by `foliwake dev` in ranges.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';

import { createDevServer } from '../../dist/server/server.js';
import { resolveDataSettings } from '../../dist/sites/file-settings.js';
import { MOVING_SQUARE } from '../helpers/video.js';
import { buildPage, dataLinkTag, errors, pageText, siteWith } from './data-helpers.js';

const T = { timeout: 60_000 };
const AT = 'clips/turn.mp4';
const data = resolveDataSettings({ files: { allow: ['video'] } });
const PAGE = pageText(`[Watch](./${AT})`);

test('the link has the type and the kind; the file is one of the page', T, async () => {
  const page = await buildPage({ 'p.md': PAGE, [AT]: MOVING_SQUARE }, { data });
  assert.deepEqual(page.diagnostics, []);
  const link = dataLinkTag({ href: `/media/${AT}`, type: 'video/mp4', kind: 'video', name: 'turn.mp4' });
  assert.ok(page.body.includes(`${link}Watch</a>`), page.body);
  assert.equal(page.data[AT].kind, 'video');
});

test('one that is cut off is an error of the page', T, async () => {
  const page = await buildPage({ 'p.md': PAGE, [AT]: MOVING_SQUARE.subarray(0, -10) }, { data });
  const [problem] = errors(page);
  assert.equal(problem.code, 'CONTENT_DATA_INVALID');
  assert.match(problem.message, /is cut off or damaged/);
});

test('`foliwake dev` sends its parts; to a site that does not name videos it is no file', T, async () => {
  const cwd = await siteWith({ [AT]: MOVING_SQUARE });
  const servers = [];
  const start = async (settings) => {
    const server = createDevServer({ cwd, contentRoot: path.join(cwd, 'content'), data: settings, log() {} });
    servers.push(server);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    return (init) => fetch(`http://127.0.0.1:${server.address().port}/media/${AT}`, init);
  };
  try {
    const part = await (await start(data))({ headers: { Range: 'bytes=5-9' } });
    assert.deepEqual([part.status, part.headers.get('content-type')], [206, 'video/mp4']);
    assert.ok(Buffer.from(await part.arrayBuffer()).equals(MOVING_SQUARE.subarray(5, 10)));
    assert.equal((await (await start(resolveDataSettings({ files: {} })))()).status, 404);
  } finally {
    await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
    await rm(cwd, { recursive: true, force: true });
  }
});
