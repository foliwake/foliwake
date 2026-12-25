// The kept site of `foliwake dev --watch`: requests share one build, and no request answers what an edit replaced.
// The servers here have no watchers at all, so an answer is fresh only because the request itself looked at the
// files. The oracle is a server without `keepSite`, which builds the site for every request.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import sharp from 'sharp';

import { createDevServer, startDevServer } from '../../dist/server/server.js';

const page = (id, body, extra = '') =>
  `---\nid: ${id}\npath: /${id}\ntitle: ${id}\n${extra}---\n\n# ${id}\n\n${body}\n`;
const withBlock = page('first', ':::note\ntext: Inside.\n:::', 'authoring: blocks-v2\n');
const NOTE = { label: { en: 'Note' }, fields: [{ name: 'text', type: 'text' }] };

const PATHS = ['/first', '/second', '/third', '/first.plain.html', '/_dev/diagnostics', '/components/components.json'];

async function listening(options) {
  let looked = 0; // the mapper is asked for every page file of a build
  const mapper = (source) => {
    if (source === 'first.md') looked += 1;
    return null;
  };
  const logs = [];
  const server = createDevServer({ ...options, mapper, log: (text) => logs.push(text) });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const get = (pathname) => fetch(`http://127.0.0.1:${server.address().port}${pathname}`, { redirect: 'manual' });
  const close = () => new Promise((resolve) => server.close(resolve));
  // buildSite asks the mapper twice for a page: when it lists the files and when it compiles them.
  return { get, close, logs, builds: () => looked / 2 };
}

async function answers(server) {
  const found = {};
  for (const pathname of PATHS) {
    const response = await server.get(pathname);
    found[pathname] = `${response.status}\n${await response.text()}`;
  }
  found.terminal = server.logs.at(-1); // problems of the site code are shown there only
  return found;
}

describe('the kept site of dev --watch', { timeout: 120_000 }, () => {
  let cwd;
  let kept;
  let fresh;
  const at = (file) => path.join(cwd, file);
  const write = async (file, value) => {
    await mkdir(path.dirname(at(file)), { recursive: true });
    await writeFile(at(file), typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value));
  };
  /** A save that no request can find half-written. */
  const save = async (file, value) => {
    await write(`${file}.tmp`, value);
    await rename(at(`${file}.tmp`), at(file));
  };
  const picture = (width) =>
    sharp({ create: { width, height: 40, channels: 3, background: '#357' } })
      .png()
      .toBuffer();
  const settled = () => new Promise((resolve) => setTimeout(resolve, 80)); // past the time a change needs to settle

  before(async () => {
    cwd = await mkdtemp(path.join(os.tmpdir(), 'foliwake-kept-'));
    await write('content/first.md', page('first', 'One.\n\n![A sign](./sign.png)'));
    await write('content/second.md', page('second', 'See [the first](/first).'));
    await write('content/sign.png', await picture(60));
    await write('styles/styles.css', 'body { color: black; }');
    await settled();
    kept = await listening({ cwd, keepSite: true });
    fresh = await listening({ cwd });
  });
  after(async () => {
    await kept?.close();
    await fresh?.close();
    if (cwd) await rm(cwd, { recursive: true, force: true });
  });

  test('requests that come together share one build, and later ones make none', async () => {
    const first = await Promise.all(['/first', '/second', '/first', '/nothing'].map((name) => kept.get(name)));
    assert.deepEqual(
      first.map((response) => response.status),
      [200, 200, 200, 404],
    );
    assert.equal(kept.builds(), 1);
    await answers(kept);
    assert.equal(kept.builds(), 1);
  });

  test('a missing file of the site is a 404 without a build, kept site or not', async () => {
    const before = [kept.builds(), fresh.builds()];
    for (const name of ['/favicon.ico', '/robots.txt', '/app.js.map', '/apple-touch-icon.png']) {
      assert.equal((await kept.get(name)).status, 404, name);
      assert.equal((await fresh.get(name)).status, 404, name);
    }
    assert.deepEqual([kept.builds(), fresh.builds()], before);
    const redirected = await fresh.get('/first.html');
    assert.deepEqual([redirected.status, redirected.headers.get('location')], [308, '/first']);
  });

  test('without keepSite every page request builds, as before', async () => {
    const before = fresh.builds();
    await fresh.get('/first');
    await fresh.get('/first');
    assert.equal(fresh.builds(), before + 2);
  });

  const edits = {
    'a page edit': () => write('content/first.md', page('first', 'Two.\n\n![A sign](./sign.png)')),
    'an edit that keeps size and modification time': async () => {
      const { atime, mtime } = await stat(at('content/first.md'));
      await write('content/first.md', page('first', 'Six.\n\n![A sign](./sign.png)'));
      await utimes(at('content/first.md'), atime, mtime);
    },
    'an editor save through a rename': async () => {
      await write('content/.first.tmp', page('first', 'Ten.\n\n![A sign](./sign.png)'));
      await rename(at('content/.first.tmp'), at('content/first.md'));
    },
    'a new page': () => write('content/deep/third.md', page('third', 'Third, see [the first](/first).')),
    'another size of a picture': async () => write('content/sign.png', await picture(90)),
    'a picture removed': () => rm(at('content/sign.png')),
    'the picture back': async () => write('content/sign.png', await picture(60)),
    'a page broken': () => write('content/first.md', '---\nid: first\npath: not a path\n---\n\nBroken.\n'),
    'the page repaired': () => write('content/first.md', page('first', 'Back.')),
    'a page removed that others link to': () => rm(at('content/first.md')),
    'the page back, with a block the site lacks': () => write('content/first.md', withBlock),
    'a new block': () => write('components/note/note.json', NOTE),
    'a stylesheet beside the block': () => write('components/note/note.css', '.note { color: red; }'),
    'the block broken': () => write('components/note/note.json', '{'),
    'the block repaired': () => write('components/note/note.json', NOTE),
    'a template': async () => {
      await write('templates/lesson/lesson.css', 'main { max-width: 40rem; }');
      await write('templates/lesson/lesson.json', { version: 1 });
      await write('content/second.md', page('second', 'See [another system](/elsewhere).', 'template: lesson\n'));
    },
    'the template removed': () => rm(at('templates'), { recursive: true }),
    'site settings': () => write('site.yaml', 'version: 1\nlinks:\n  external:\n    - /elsewhere\n'),
    'broken site settings': () => write('site.yaml', 'version: [\n'),
    'a reference table': () => write('references/signs.json', { broken: true }),
    'the content folder away': () => rename(at('content'), at('content-away')),
    'the content folder back': () => rename(at('content-away'), at('content')),
  };
  for (const [what, edit] of Object.entries(edits)) {
    test(`the next request has it: ${what}`, async () => {
      await settled();
      const before = await answers(kept);
      await edit();
      const now = await answers(kept);
      assert.deepEqual(now, await answers(fresh));
      assert.notDeepEqual(now, before, 'the edit shows somewhere');
      await settled();
      await kept.get('/second');
      const builds = kept.builds();
      assert.deepEqual(await answers(kept), now);
      assert.equal(kept.builds(), builds, 'and is kept again');
    });
  }

  test('edits while requests run: once they stop, nothing old is answered', async () => {
    const requests = [];
    for (let round = 1; round <= 12; round += 1) {
      await save('content/second.md', page('second', `Round ${round}.`));
      const expected = round;
      requests.push(
        kept.get('/second').then(async (response) => {
          const shown = Number(/Round (\d+)\./.exec(await response.text())?.[1]);
          assert.ok(shown >= expected, `asked after round ${expected}, answered round ${shown}`);
        }),
      );
      await new Promise((resolve) => setTimeout(resolve, 7));
    }
    await Promise.all(requests);
    assert.match(await (await kept.get('/second')).text(), /Round 12\./);
  });
});

test('dev --watch keeps the site from its start; without --watch it does not', { timeout: 60_000 }, async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'foliwake-kept-watch-'));
  await mkdir(path.join(cwd, 'content'));
  await writeFile(path.join(cwd, 'content/first.md'), page('first', 'One.'));
  await new Promise((resolve) => setTimeout(resolve, 80));
  try {
    for (const liveReload of [true, false]) {
      let looked = 0;
      const mapper = () => {
        looked += 1;
        return null;
      };
      const server = await startDevServer({ cwd, port: 0, mapper, liveReload, log: () => {} });
      try {
        const before = looked;
        const url = `http://127.0.0.1:${server.address().port}/first`;
        assert.equal((await fetch(url)).status, 200);
        assert.equal((await fetch(url)).status, 200);
        assert.equal(looked - before, liveReload ? 0 : 4);
      } finally {
        await new Promise((resolve) => server.close(resolve));
        await server.stopped;
      }
    }
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
