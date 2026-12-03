// buildSite renders a few pages at once: however late each page's images resolve, the
// result (pages, their HTML and media, diagnostics, order) is the one of a serial render.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { buildSite } from '../../dist/content/index.js';
import { createPublishMediaProvider } from '../../dist/media/index.js';
import { fixtureImages } from '../media/fixture-images.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('pages whose images resolve late or early give the same site', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-page-concurrency-'));
  try {
    const root = path.join(dir, 'content');
    await mkdir(path.join(root, 'images'), { recursive: true });
    const names = [...(await fixtureImages())];
    for (const [name, bytes] of names) await writeFile(path.join(root, 'images', name), bytes);
    for (let p = 0; p < 9; p++) {
      const [name] = names[p % names.length];
      const broken = p === 4 ? '\n\n![missing](images/none.png)' : '';
      await writeFile(path.join(root, `page-${p}.md`), `---\nid: page-${p}\npath: /page-${p}\ntitle: Page ${p}\n---\n\n# Page ${p}\n\n![${name}](images/${name})${broken}\n`);
    }
    // Delay each description by its page: early pages finish last.
    const delayed = (delays) => {
      const media = createPublishMediaProvider({ contentRoot: root });
      return { describe: async (source) => (await sleep(delays(source)), media.describe(source)) };
    };
    const serialLike = await buildSite({ cwd: dir, contentRoot: root, media: delayed(() => 0) });
    const reversed = await buildSite({ cwd: dir, contentRoot: root, media: delayed((source) => 40 - 4 * names.findIndex(([name]) => source.endsWith(name))) });
    assert.equal(serialLike.pages.length, 9);
    assert.ok(serialLike.diagnostics.length > 0, 'the missing image is reported');
    assert.deepEqual(reversed, serialLike);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
