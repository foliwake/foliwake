// `pageImage: first` in site.yaml (docs/contracts/content-components.md §2.2): a page that names no image gets the
// first picture of its body, in the entry, the index and the link preview. The setting holds for a site as a whole: it
// goes on and off with a rebuild of every page, and no operation puts pages compiled under both together. Which picture
// is chosen: test/content/page-picture.test.js.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

import { startOrigin } from '@foliwake/origin/server';

import { entryDigest } from '../../dist/publish/records.js';
import { T, assetSite, codeOf, done, picture, previewed } from '../catalog/asset-site.js';
import {
  COLOURS,
  by,
  column,
  preparedCode,
  publish,
  queryOf,
  recorded,
  releaseAt,
  releasedCode,
} from './query-image-site.js';

const ON = { 'site.yaml': 'version: 1\npageImage: first\n' };
const OFF = { 'site.yaml': 'version: 1\n' };
const STYLE = { 'styles/styles.css': '/* new */\n' };
const INDEX = { 'query.yaml': queryOf(['title', 'image.src']).replace('["/cover", "/photo", "/plain"]', '["/**"]') };
const ALL = ['mulch', 'road', 'named', 'plain'];
const MEDIA_URL = /^\/media\/[0-9a-f]{64}\.[a-z]+$/;
/** Exact read count with settings in the code record. */
const PREVIEW_READS = 16;
const ROAD = '![Road](images/road.jpg)';

/** A site with an index of pictures and the pages of ALL; `live`: the pages published at the start. */
async function withSite(run, { code = {}, live = ALL } = {}) {
  const pages = { mulch: '![Mulch](asset:garden/mulch)', road: ROAD, named: '', plain: 'No picture.' };
  const armed = { beforeCas: null };
  const beforeCas = async () => {
    const once = armed.beforeCas;
    armed.beforeCas = null;
    await once?.();
  };
  const site = await assetSite({ pages, options: { hooks: { beforeCas } } });
  try {
    await site.write('named', ROAD, 'image: asset:garden/mulch\n');
    site.item = await site.editor.create('garden/mulch', await picture(40, 20, COLOURS.red), { en: 'Mulch.' });
    await releasedCode(site, { ...INDEX, ...code });
    if (live.length > 0) await publish(site, live);
    await run(site, armed);
  } finally {
    await site.close();
  }
}

/** The whole-site rebuild on new code, reviewed and released; returns its preview. */
async function migrated(site, files) {
  const codeRelease = await preparedCode(site, files);
  const prepared = await site.publisher.prepareMigration({ ...by, codeRelease });
  done(prepared);
  done(await site.publisher.commitMigration({ ...by, preview: prepared.siteRelease }));
  return prepared.siteRelease;
}

/** Runs `start`; right before it writes its reference, another publisher does `other`. */
async function overtaken(site, armed, start, other) {
  const second = await site.another();
  armed.beforeCas = () => other({ ...site, publisher: second });
  try {
    return await start();
  } finally {
    second.close();
  }
}

/** The entry of an operation in the state database, changed by `edit`: as an engine from before some field left it. */
function editIntent(site, operationId, edit) {
  const db = new DatabaseSync(path.join(site.workspace.cwd, '.foliwake', 'publisher.sqlite'));
  const { intent } = db.prepare('SELECT intent FROM operations WHERE operation_id = ?').get(operationId);
  const body = JSON.parse(intent);
  edit(body);
  db.prepare('UPDATE operations SET intent = ? WHERE operation_id = ?').run(JSON.stringify(body), operationId);
  db.close();
}

/** The intents of earlier engines: without the pinned policy, and also without the code that compiled the pages. */
const OLDER = {
  'its code but no policy': (intent) => delete intent.compilation_policy,
  'neither its code nor a policy': (intent) => {
    delete intent.compilation_policy;
    delete intent.compilation_code_release;
  },
};

/**
 * `start` loses its reference write without an answer and stops, as an operation of an earlier engine (`edit`).
 * Another publisher does `other`; then this one recovers and has to rebase. Returns the recovered operation.
 */
async function recovered(site, armed, { channel, start, edit, other, damage = () => {} }) {
  const key = `refs/${channel}.json`;
  armed.beforeCas = () => {
    site.store.injectFault({ op: 'putIfMatch', key, when: 'before', kind: 'ambiguous' });
    site.store.injectFault({ op: 'get', key, when: 'before', kind: 'unavailable' });
  };
  const unknown = await start();
  assert.equal(unknown.state, 'commit_unknown', JSON.stringify(unknown));
  editIntent(site, unknown.operationId, edit);
  const second = await site.another();
  await other({ ...site, publisher: second });
  second.close();
  damage();
  await site.reopen();
  const [operation] = (await site.publisher.recover()).operations;
  assert.ok(site.publisher.history(unknown.operationId).some(({ state }) => state === 'rebasing'));
  return operation;
}

const promoted = async (site, files) =>
  site.publisher.promoteCode({ ...by, codeRelease: await preparedCode(site, files) });
const liveRelease = async (site) => (await releaseAt(site, 'live')).id;
const withoutImage = ({ metadata: { image, image_srcset, ...metadata }, ...entry }) => ({ ...entry, metadata });

/** Runs `refused` and checks that it changed nothing on live; returns its message. */
async function refusal(site, code, refused) {
  const before = await liveRelease(site);
  const result = await refused();
  assert.equal(codeOf(result), code, JSON.stringify(result));
  assert.equal(await liveRelease(site), before, 'live is unchanged');
  return result.message;
}

test('on and off by a rebuild: only the image of pages that name none changes, and their digest', T, async () => {
  await withSite(async (site) => {
    const before = await site.entries('live');
    assert.deepEqual([before.mulch.metadata.image, before.road.metadata.image], [undefined, undefined]);
    assert.equal((await column(site, 'live', 'image.src'))['/road'], '');

    await migrated(site, ON);
    const on = await site.entries('live');
    for (const page of ALL) assert.deepEqual(withoutImage(on[page]), withoutImage(before[page]), page);
    for (const page of ['named', 'plain']) assert.deepEqual(on[page], before[page], `${page} is as it was`);
    for (const page of ['mulch', 'road']) {
      const { image } = on[page].metadata;
      assert.match(image, MEDIA_URL);
      assert.ok(on[page].media.includes(image.slice(1)), 'a file that the page has already');
      assert.notEqual(entryDigest(on[page], 2), entryDigest(before[page], 2));
    }
    assert.equal(on.mulch.metadata.image, on.named.metadata.image, 'the same picture, chosen and named');
    assert.deepEqual(on.mulch.metadata.image_srcset, on.named.metadata.image_srcset);
    assert.equal(on.mulch.metadata.image_srcset[0].url, on.mulch.metadata.image, 'one size: a small picture');
    assert.deepEqual(await column(site, 'live', 'image.src'), { ...(await recorded(site, 'live')), '/plain': '' });

    await migrated(site, OFF);
    assert.deepEqual(await site.entries('live'), before);
  });
});

test('the preview of the rebuild has the chosen pictures in its index, before anything is live', T, async () => {
  await withSite(async (site) => {
    const codeRelease = await preparedCode(site, ON);
    done(await site.publisher.prepareMigration({ ...by, codeRelease }));
    const chosen = await column(site, 'preview', 'image.src');
    assert.match(chosen['/mulch'], MEDIA_URL);
    assert.match(chosen['/road'], MEDIA_URL);
    assert.equal(chosen['/plain'], '');
    assert.equal((await column(site, 'live', 'image.src'))['/road'], '');
  });
});

for (const [change, { code, next }] of Object.entries({ on: { code: OFF, next: ON }, off: { code: ON, next: OFF } })) {
  test(`code that only turns it ${change} is refused while pages are live, and says what to run`, T, async () => {
    await withSite(
      async (site) => {
        const codeRelease = await preparedCode(site, next);
        const promote = () => site.publisher.promoteCode({ ...by, codeRelease });
        const message = await refusal(site, 'PAGE_IMAGE_SETTING_CHANGED', promote);
        assert.ok(message.includes(`migration prepare ${codeRelease}`), message);
      },
      { code },
    );
  });

  test(`a code rollback that would turn it ${change} is refused; a full rollback takes pages and code`, T, async () => {
    await withSite(
      async (site) => {
        const target = await releaseAt(site, 'live');
        const before = await site.entries('live');
        await migrated(site, code === OFF ? ON : OFF);
        const back = () => site.publisher.rollbackCode({ ...by, to: target.sr.code_release });
        assert.match(await refusal(site, 'PAGE_IMAGE_SETTING_CHANGED', back), /whole-site rebuild/);
        done(await site.publisher.rollback({ ...by, to: target.id }));
        assert.deepEqual(await site.entries('live'), before);
      },
      { code },
    );
  });
}

test('after a full rollback a full preview with the restored code takes the key out of the preview', T, async () => {
  await withSite(async (site) => {
    const before = await releaseAt(site, 'live');
    await migrated(site, ON);
    done(await site.publisher.rollback({ ...by, to: before.id }));
    done(await site.publisher.preview({ ...by, compilationCode: before.sr.code_release }));
    const { sr } = await releaseAt(site, 'preview');
    assert.deepEqual([sr.code_release, sr.prepared_for_code], [before.sr.code_release, undefined]);
    assert.equal((await recorded(site, 'preview'))['/road'], undefined);
    await previewed(site);
    assert.equal((await releaseAt(site, 'preview')).sr.code_release, before.sr.code_release, 'later ones stay on it');
  });
});

test('without live pages code may turn it on; code that keeps it goes live as ever', T, async () => {
  await withSite(
    async (site) => {
      done(await promoted(site, ON));
      await publish(site, ALL);
      assert.match((await recorded(site, 'live'))['/road'], MEDIA_URL);
      done(await promoted(site, STYLE));
    },
    { live: [] },
  );
});

test('a preview for code with the other setting holds every page, or is refused', T, async () => {
  await withSite(async (site) => {
    const compilationCode = await preparedCode(site, ON);
    const previewOf = (request) => site.publisher.preview({ ...by, ...request });
    const selected = await previewOf({ pages: ['road'], compilationCode });
    assert.equal(codeOf(selected), 'PUBLISH_PREVIEW_RECONCILE', JSON.stringify(selected));
    assert.match(selected.message, /mulch, named, plain were built by code with no `pageImage`/);

    done(await previewOf({ compilationCode }));
    assert.match((await recorded(site, 'preview'))['/road'], MEDIA_URL);

    // The pages kept from that preview were built with the setting, although the preview shows them with live code.
    await site.write('plain', 'Edited.');
    const onLiveCode = await previewOf({ pages: ['plain'] });
    assert.equal(codeOf(onLiveCode), 'PUBLISH_PREVIEW_RECONCILE', JSON.stringify(onLiveCode));
    assert.match(onLiveCode.message, /mulch, questions, road were built by code with `pageImage: first`/);
    const removed = await site.publisher.unpreview({ ...by, path: '/road' });
    assert.equal(codeOf(removed), 'PUBLISH_PREVIEW_RECONCILE', JSON.stringify(removed));

    done(await previewOf({}));
    assert.equal((await recorded(site, 'preview'))['/road'], undefined);
    done(await previewOf({ pages: ['plain'] }));
  });
});

test(
  'a full preview for such code is refused when a live page is left out, whose copy has the other setting',
  T,
  async () => {
    await withSite(async (site) => {
      const compilationCode = await preparedCode(site, ON);
      await site.write('plain', '![None](images/none.jpg)');
      const result = await site.publisher.preview({ ...by, compilationCode });
      assert.equal(codeOf(result), 'PUBLISH_PREVIEW_RECONCILE', JSON.stringify(result));
      assert.match(result.message, /Page\(s\) plain were/);
    });
  },
);

test('a selected preview overtaken by the rebuild does not join its preview', T, async () => {
  await withSite(async (site, armed) => {
    await previewed(site);
    // Live and the preview have this page as it was, so only the setting tells that the new version does not fit.
    await site.write('plain', `A picture now.\n\n${ROAD}`);
    const preview = () => site.publisher.preview({ ...by, pages: ['plain'] });
    const result = await overtaken(site, armed, preview, async (other) => {
      await site.write('plain', 'No picture.');
      await migrated(other, ON);
    });
    assert.equal(codeOf(result), 'PUBLISH_PREVIEW_RECONCILE', JSON.stringify(result));
    assert.match(result.message, /Page\(s\) plain were built by code with no `pageImage`/);
    assert.match((await recorded(site, 'preview'))['/road'], MEDIA_URL, 'the preview of the rebuild stays');
  });
});

const OTHER_SETTINGS = { pageImage: ON, 'the default dialect': { 'site.yaml': 'version: 1\nauthoring: blocks-v3\n' } };
for (const [setting, files] of Object.entries(OTHER_SETTINGS)) {
  test(`the first pages of a site do not go live on code that changed ${setting} meanwhile`, T, async () => {
    await withSite(
      async (site, armed) => {
        const first = () => site.publisher.publish({ ...by, pages: ['road'] });
        const result = await overtaken(site, armed, first, async (other) => done(await promoted(other, files)));
        assert.equal(codeOf(result), 'PUBLISH_CODE_CHANGED', JSON.stringify(result));
        assert.deepEqual(await site.entries('live'), {});
        await publish(site, ['road']);
      },
      { live: [] },
    );
  });
}

for (const [shape, edit] of Object.entries(OLDER)) {
  const publishRoad = (site) => () => site.publisher.publish({ ...by, pages: ['road'] });
  const previewPlain = (site) => () => site.publisher.preview({ ...by, pages: ['plain'] });

  test(`an unfinished publication with ${shape} goes on over unchanged code`, T, async () => {
    await withSite(
      async (site, armed) => {
        const other = (second) => publish(second, ['plain']);
        done(await recovered(site, armed, { channel: 'live', start: publishRoad(site), edit, other }));
        assert.deepEqual(Object.keys(await site.entries('live')).sort(), ['plain', 'road']);
      },
      { live: [] },
    );
  });

  test(`an unfinished publication with ${shape} does not go live on code with the setting`, T, async () => {
    await withSite(
      async (site, armed) => {
        const other = async (second) => done(await promoted(second, ON));
        const result = await recovered(site, armed, { channel: 'live', start: publishRoad(site), edit, other });
        assert.equal(codeOf(result), 'PUBLISH_CODE_CHANGED', JSON.stringify(result));
        assert.deepEqual(await site.entries('live'), {});
      },
      { live: [] },
    );
  });

  test(`an unfinished publication with ${shape} is refused when that code cannot be read`, T, async () => {
    await withSite(
      async (site, armed) => {
        const { sr } = await releaseAt(site, 'live');
        const key = `code-releases/${sr.code_release}.json`;
        const damage = () => site.store.injectFault({ op: 'get', key, when: 'before', kind: 'unavailable', times: 9 });
        const other = async (second) => done(await promoted(second, STYLE));
        const start = publishRoad(site);
        const result = await recovered(site, armed, { channel: 'live', start, edit, other, damage });
        assert.equal(codeOf(result), 'PUBLISH_STORE_FAILED', JSON.stringify(result));
        assert.deepEqual(await site.entries('live'), {});
      },
      { live: [], code: OFF },
    );
  });

  test(`an unfinished preview with ${shape} goes on over unchanged code`, T, async () => {
    await withSite(async (site, armed) => {
      await previewed(site);
      await site.write('plain', 'Edited.');
      const other = async (second) => {
        await site.write('road', `Edited.\n\n${ROAD}`);
        await previewed(second, ['road']);
      };
      done(await recovered(site, armed, { channel: 'preview', start: previewPlain(site), edit, other }));
    });
  });

  test(`an unfinished preview with ${shape} does not join the preview of a rebuild`, T, async () => {
    await withSite(async (site, armed) => {
      await previewed(site);
      await site.write('plain', `A picture now.\n\n${ROAD}`);
      const other = async (second) => {
        await site.write('plain', 'No picture.');
        await migrated(second, ON);
      };
      const result = await recovered(site, armed, { channel: 'preview', start: previewPlain(site), edit, other });
      assert.equal(codeOf(result), 'PUBLISH_PREVIEW_RECONCILE', JSON.stringify(result));
    });
  });
}

test('with the setting off a preview reads nothing for it, and needs no code from before', T, async () => {
  await withSite(
    async (site) => {
      await previewed(site, ['plain']);
      const { sr } = await releaseAt(site, 'live');
      done(await promoted(site, STYLE));
      await site.reopen();
      const mark = site.store.log.length;
      await previewed(site, ['plain']);
      const read = site.store.log.slice(mark).filter(([op]) => op === 'get' || op === 'head');
      const ofOldCode = read.filter(([, key]) => key.includes(sr.code_release));
      assert.deepEqual(ofOldCode, []);
      assert.deepEqual(
        read.filter(([, key]) => key.endsWith('/site.yaml')),
        [],
      );
      assert.equal(read.length, PREVIEW_READS);
    },
    { code: OFF },
  );
});

test('code that turns it on does not go live over a page published meanwhile without it', T, async () => {
  await withSite(
    async (site, armed) => {
      const codeRelease = await preparedCode(site, ON);
      const promote = () => site.publisher.promoteCode({ ...by, codeRelease });
      const result = await overtaken(site, armed, promote, (other) => publish(other, ['road']));
      assert.equal(codeOf(result), 'PAGE_IMAGE_SETTING_CHANGED', JSON.stringify(result));
      assert.equal((await recorded(site, 'live'))['/road'], undefined);
    },
    { live: [] },
  );
});

test('a preview reviewed before the rebuild cannot be published after it', T, async () => {
  await withSite(async (site) => {
    await site.write('road', `Edited.\n\n${ROAD}`);
    const preview = await previewed(site, ['road']);
    const codeRelease = await preparedCode(site, ON);
    // The rebuild went live, and the reviewed preview is still the current one.
    const reference = await site.store.get('refs/preview.json');
    const prepared = await site.publisher.prepareMigration({ ...by, codeRelease });
    done(prepared);
    done(await site.publisher.commitMigration({ ...by, preview: prepared.siteRelease }));
    const now = await site.store.get('refs/preview.json');
    await site.store.putIfMatch('refs/preview.json', reference.body, now.token, 'application/json');
    const old = () => site.publisher.publish({ ...by, pages: ['road'], expect: { preview } });
    await refusal(site, 'PUBLISH_CODE_CHANGED', old);
  });
});

test('while the new code waits, its preview keeps the setting and live pages are published without it', T, async () => {
  await withSite(async (site) => {
    const codeRelease = await preparedCode(site, ON);
    done(await site.publisher.prepareMigration({ ...by, codeRelease }));
    await site.write('road', `Edited.\n\n${ROAD}`);
    const preview = await previewed(site, ['road']);
    const waiting = await recorded(site, 'preview');
    assert.match(waiting['/road'], MEDIA_URL);

    await publish(site, ['road'], { expect: { preview } });
    assert.equal((await recorded(site, 'live'))['/road'], undefined);
    done(await site.publisher.commitMigration({ ...by, preview }));
    assert.deepEqual(await recorded(site, 'live'), waiting);
  });
});

test('a replaced catalogue picture and an `image:` written later change the page as any edit does', T, async () => {
  await withSite(
    async (site) => {
      const first = (await column(site, 'live', 'image.src'))['/mulch'];
      await site.editor.replace(site.item, await picture(44, 22, COLOURS.blue));
      const replaced = await previewed(site, ['mulch']);
      const second = (await column(site, 'preview', 'image.src'))['/mulch'];
      assert.match(second, MEDIA_URL);
      assert.notEqual(second, first);
      await publish(site, ['mulch'], { expect: { preview: replaced } });
      assert.equal((await column(site, 'live', 'image.src'))['/mulch'], second);

      await site.write('road', ROAD, 'image: asset:garden/mulch\n');
      await publish(site, ['road']);
      assert.equal((await column(site, 'live', 'image.src'))['/road'], second);
    },
    { code: ON },
  );
});

test('the link preview of a live page shows the chosen picture, and the origin serves it', T, async (t) => {
  await withSite(
    async (site) => {
      const liveUrl = 'https://www.example.com';
      const server = await startOrigin({
        store: site.store,
        site: 'test',
        port: 0,
        log() {},
        channel: 'live',
        liveUrl,
      });
      t.after(() => new Promise((resolve) => server.close(resolve)));
      const address = `http://127.0.0.1:${server.address().port}`;
      const { road } = await site.entries('live');
      const html = await (await fetch(`${address}/road`)).text();
      assert.ok(html.includes(`<meta property="og:image" content="${liveUrl}${road.metadata.image}">`), html);
      assert.equal((await fetch(address + road.metadata.image)).status, 200);
      assert.doesNotMatch(await (await fetch(`${address}/plain`)).text(), /og:image/);
    },
    { code: ON },
  );
});
