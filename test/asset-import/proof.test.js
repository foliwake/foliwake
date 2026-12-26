// What a plan stands on and what proves its end (docs/contracts/media-catalog.md §13): live before the import, and a
// preview of the rewritten pages that gives the same HTML. For a folder of files, and for a Git source whose pages get
// ids of their own, which the server writes into them and the working copy does not have.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { takeInventory } from '../../dist/asset-import/inventory.js';
import { makePlan } from '../../dist/asset-import/make-plan.js';
import { verifyPlan } from '../../dist/asset-import/verify.js';
import { T, importSite, newPicture, page, samplePages } from './import-site.js';

const codes = ({ blocked }) => [...new Set(blocked.map(({ code }) => code))].sort();

/** The sample, a page that already names an item and a key, and one that shows a picture beside it. */
async function mixedSample(t) {
  const sample = await samplePages();
  await t.person('catalog/one', await newPicture());
  sample.pages.mixed = ['![One](asset:catalog/one)\n\n![Yield](art:signs/yield)', ''];
  sample.pages.beside = ['![Stop](art:signs/stop)\n\n![Beside](./beside.png)', ''];
  return sample;
}

const SOURCES = { 'a folder of files': {}, 'a Git source with ids of its own': { fromGit: true } };

for (const [name, options] of Object.entries(SOURCES)) {
  describe(name, () => {
    let t;
    let sample;
    let plan;
    const file = (at) => path.join(t.root, at);
    const write = async () => {
      await t.write(sample);
      await writeFile(file('beside.png'), sample.beside);
    };
    const put = (id, body, fields) => writeFile(file(`${id}.md`), page(id, body, fields));
    const differences = async () => (await verifyPlan(t.server, plan, { preview: true })).differences;

    before(async () => {
      t = await importSite(options);
      sample = { ...(await mixedSample(t)), beside: await newPicture() };
      // A Git source with pictures in Drive does not fetch the page image by art key.
      if (options.fromGit) sample.pages.signs[1] = '';
      await write();
    }, T);
    after(() => t?.close());

    test('no plan before the pages are live', T, async () => {
      assert.deepEqual(codes(await t.plan()), ['NOT_LIVE']);
      await t.preview();
      assert.deepEqual(codes(await t.plan()), ['PAGE_NOT_AS_LIVE']);
    });

    /** What was done to the folder since it went live, and what the plan says. */
    const CHANGES = {
      'a page changed': () => put('stop', '![Stop](art:signs/stop) more'),
      'a page lost its last art key': () => put('stop', '![Stop](./beside.png)'),
      'a page was removed': () => rm(file('stop.md')),
      'a page is new': () => put('late', 'No picture.'),
    };
    for (const [what, change] of Object.entries(CHANGES)) {
      test(`blocked, before and after a preview: ${what}`, T, async () => {
        await write();
        await t.goLive();
        assert.deepEqual((await t.plan()).blocked, []);
        await change();
        const early = codes(await t.plan());
        assert.ok(early.includes('FOLDER_NOT_PREVIEWED') || early.includes('PAGES_DIFFER'), String(early));
        await t.preview();
        // A preview keeps a page of live that the source lost, so that one is told as missing here.
        const late = codes(await t.plan());
        assert.ok(late.includes(what === 'a page was removed' ? 'PAGES_DIFFER' : 'PAGE_NOT_AS_LIVE'), String(late));
      });
    }

    test('the rewritten pages give the HTML that was live, byte for byte', T, async () => {
      await rm(file('late.md'), { force: true });
      await write();
      await t.goLive();
      plan = await t.plan();
      assert.deepEqual(plan.blocked, []);
      assert.equal(plan.pages.length, 6);
      const isRenamed = plan.pages.every(({ id, path: at }) => at !== `/${id}`);
      assert.equal(isRenamed, options.fromGit === true, 'the ids of the Git source are not those of its files');
      await t.apply(plan);
      assert.ok(
        (await differences()).every(({ use }) => use !== null),
        'not rewritten yet: only the uses differ',
      );
      await t.rewrite(plan);
      await t.preview();
      const verdict = await verifyPlan(t.server, plan, { preview: true });
      assert.deepEqual(verdict.differences, []);
      assert.deepEqual([verdict.pages, verdict.uses], [6, plan.uses.length]);
    });

    /** A wrong rewrite of one page → the page that differs. */
    const WRONG = {
      'the right picture in the wrong place': [
        'beside',
        () => put('beside', '![Stop](./beside.png)\n\n![Beside](asset:signs/stop)'),
      ],
      "the shared picture on a country's page": [
        'georgia',
        () => put('georgia', '![Stop](asset:signs/stop) and `![no](art:in/code)`', 'country: ge\n'),
      ],
      'a page without art keys that changed': ['added', () => put('added', 'New.')],
      'a page that is gone': ['stop', () => rm(file('stop.md'))],
    };
    for (const [what, [id, spoil]] of Object.entries(WRONG)) {
      test(`fails: ${what}`, T, async () => {
        const kept = await readFile(file(`${id}.md`)).catch(() => null);
        await spoil();
        await t.preview();
        const found = await differences();
        assert.ok(found.length > 0);
        assert.deepEqual([...new Set(found.map((each) => each.page))], [`/${id}`]);
        if (kept === null) await rm(file(`${id}.md`));
        else await writeFile(file(`${id}.md`), kept);
      });
    }

    test('a publish of the rewritten pages is no way around the proof', T, async () => {
      await put('stop', '![Stop](asset:signs/yield)');
      await t.goLive();
      assert.ok((await differences()).some((each) => each.page === '/stop' && each.use === null));
    });
  });
}

test("a picture over the site's own limit blocks the plan, although this computer would take it", T, async () => {
  const t = await importSite({ files: { limits: { image: { maxBytes: 90 } } } });
  try {
    await t.write(await samplePages());
    const [source] = t.site.sources;
    const inventory = await takeInventory({ site: { ...t.site, data: null }, source, root: t.root, library: null });
    assert.deepEqual(inventory.problems, []);
    const { blocked } = await makePlan(t.server, source, inventory);
    assert.equal(blocked.filter(({ code }) => code === 'PICTURE_REFUSED').length, 4);
  } finally {
    await t.close();
  }
});
