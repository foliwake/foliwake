// Publishing pages that name pictures of the media catalog (docs/contracts/media-catalog.md §7.4): on every path that
// sends a live commit, what was prepared or reviewed goes live whatever the catalog says since, and nothing goes live
// when an object it needs is gone.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { objectKeyOf } from '../../dist/catalog/index.js';
import { CHANGES, PATHS, pathSite, publish, usesKeyOf } from './asset-paths.js';
import { ORIGINAL_FAULTS, T, codeOf, done, picture, previewed } from './asset-site.js';

const by = { requestedBy: 'test' };
/** A name as a shell takes it. */
const typed = (name) => (name.startsWith('~') ? `'${name}'` : name);
const GREEN = { r: 10, g: 200, b: 10 };

/** Live shows `signs` exactly as `expected`, with the alt texts of then, and names no private key. */
async function assertLiveAs(site, expected) {
  const { signs } = await site.entries('live');
  assert.deepEqual(signs.metadata.assets, expected.metadata.assets);
  assert.equal(signs.source_digest, expected.source_digest);
  assert.deepEqual(signs.media, expected.media);
  const html = await site.body(signs, '');
  const alts = [...html.matchAll(/<img[^>]* alt="([^"]*)"/g)].map(([, alt]) => alt);
  assert.deepEqual(alts, ['An arm.', 'My words']); // each occurrence its own, in the order of the page
  const to = `${site.item}@1`;
  assert.deepEqual(
    (await site.uses(signs)).map(({ occ, to: bound, took }) => ({ occ, to: bound, took })),
    [
      { occ: 'body:image:1', to, took: { alt: 'An arm.' } },
      { occ: 'body:image:2', to, took: {} },
    ],
  );
  assert.doesNotMatch(html + JSON.stringify(signs), /private\//);
}

for (const [path, { prepare, run, rollback = false }] of Object.entries(PATHS)) {
  for (const [change, { apply, faulty }] of Object.entries(CHANGES)) {
    const goes = faulty === undefined || (rollback && faulty === 'original');
    test(`${path}, ${change}: ${goes ? 'live is as prepared' : 'nothing goes live'}`, T, async () => {
      const site = await pathSite();
      try {
        const [expected, start] = await prepare(site);
        const result = await run(site, start, () => apply(site, expected));
        if (goes) {
          done(result);
          await assertLiveAs(site, expected);
          return;
        }
        assert.equal(codeOf(result), 'PUBLISH_BINDING_UNAVAILABLE', JSON.stringify(result));
        assert.equal(result.state, 'failed');
        assert.doesNotMatch(JSON.stringify(result), new RegExp(`private/|${site.version.sha256}`));
        assert.equal((await site.entries('live')).signs, undefined);
      } finally {
        await site.close();
      }
    });
  }
}

test('a storage that does not answer at the recovery leaves the outcome unknown, and tells no key', T, async () => {
  const site = await pathSite();
  try {
    const { prepare, run } = PATHS['the recovery of a reviewed publication'];
    const [expected, start] = await prepare(site);
    const key = objectKeyOf(site.version);
    const silent = ORIGINAL_FAULTS['a storage that does not answer'];
    const unknown = await run(site, start, () => site.faults.set(key, silent));
    assert.equal(unknown.state, 'commit_unknown', JSON.stringify(unknown));
    assert.doesNotMatch(JSON.stringify(unknown), /private\/|secret/);
    site.faults.clear();
    done((await site.publisher.recover()).operations[0]);
    await assertLiveAs(site, expected);
  } finally {
    await site.close();
  }
});

/** Path → how it ends when the uses record holds other bytes: the store is damaged, and its key is told to nobody. */
const DAMAGED = {
  'a reviewed publication': ['failed', 'PUBLISH_STORE_FAILED'],
  'a reviewed publication, changed right before its live write': ['failed', 'PUBLISH_STORE_FAILED'],
  'a migration commit': ['failed', 'PUBLISH_STORE_FAILED'],
  'a full rollback': ['failed', 'PUBLISH_STORE_FAILED'],
  'the recovery of a reviewed publication': ['commit_unknown', 'PUBLISH_COMMIT_UNKNOWN'],
};
for (const [path, [state, code]] of Object.entries(DAMAGED)) {
  test(`${path}, other bytes in the uses record: ${state}, and no key is told`, T, async () => {
    const site = await pathSite();
    try {
      const [expected, start] = await PATHS[path].prepare(site);
      const key = usesKeyOf(expected);
      const result = await PATHS[path].run(site, start, () => site.faults.set(key, Buffer.from('other')));
      assert.deepEqual([result.state, codeOf(result)], [state, code], JSON.stringify(result));
      assert.doesNotMatch(JSON.stringify(result), /private\/|bindings\//);
      assert.equal((await site.entries('live')).signs, undefined);
    } finally {
      await site.close();
    }
  });
}

test('the check after the commit names delivered files only, whatever else is gone by then', T, async () => {
  const site = await pathSite();
  try {
    const { prepare } = PATHS['a reviewed publication'];
    const [expected, start] = await prepare(site);
    site.armed.last = () => {
      for (const key of [...expected.media, usesKeyOf(expected), objectKeyOf(site.version)]) {
        site.faults.set(key, 'missing');
      }
    };
    const result = await start();
    done(result);
    assert.deepEqual(result.objectWarnings, [{ code: 'RELEASE_OBJECT_MISSING', keys: [...expected.media].sort() }]);
    assert.doesNotMatch(JSON.stringify(result), /private\/|bindings\//);
  } finally {
    await site.close();
  }
});

test('a full rollback asks for no original and leaves the catalog as it is', T, async () => {
  const site = await pathSite();
  try {
    const { prepare, run } = PATHS['a full rollback'];
    const [expected, start] = await prepare(site);
    await site.editor.replace(site.item, await picture(44, 22, GREEN));
    const before = await site.editor.itemOf(site.item);
    const reads = site.reads.catalog;
    const silent = ORIGINAL_FAULTS['a storage that does not answer'];
    done(await run(site, start, () => before.versions.forEach((each) => site.faults.set(objectKeyOf(each), silent))));
    await assertLiveAs(site, expected);
    assert.equal(site.reads.catalog, reads);
    assert.deepEqual(await site.editor.itemOf(site.item), before);
  } finally {
    await site.close();
  }
});

test('a reviewed publication reads no catalog', T, async () => {
  const site = await pathSite();
  try {
    const preview = await previewed(site);
    const reads = site.reads.catalog;
    done(await publish(site, ['signs'], preview));
    assert.equal(site.reads.catalog, reads);
  } finally {
    await site.close();
  }
});

test('an alt text the item got after the review stays out; the next preview has it', T, async () => {
  const site = await pathSite();
  try {
    const map = await site.editor.create('maps/town', await picture(30, 30, GREEN));
    await site.write('town', '![](asset:maps/town)');
    const preview = await previewed(site);
    await site.editor.editAlt(map, { en: 'A town.' });
    done(await publish(site, ['town'], preview));
    assert.match(await site.body((await site.entries('live')).town, ''), /alt=""/);
    done(await publish(site, ['town'], await previewed(site)));
    assert.match(await site.body((await site.entries('live')).town, ''), /alt="A town\."/);
  } finally {
    await site.close();
  }
});

test('pages of two previews go live together, each with its own version of one item', T, async () => {
  const site = await pathSite();
  try {
    await site.write('other', '![Other](asset:signs/arm)');
    await previewed(site);
    await site.editor.replace(site.item, await picture(44, 22, GREEN));
    const preview = await previewed(site, ['other']);
    await site.editor.replace(site.item, await picture(46, 23, GREEN));
    done(await publish(site, ['signs', 'other'], preview));
    const { signs, other } = await site.entries('live');
    assert.deepEqual(Object.keys(signs.metadata.assets.versions), [`${site.item}@1`]);
    assert.deepEqual(Object.keys(other.metadata.assets.versions), [`${site.item}@2`]);
  } finally {
    await site.close();
  }
});

/** Another preview lands first, or the preview write gets no answer: neither holds the pages of the migration. */
const NOT_LANDED = {
  'another preview was saved first': {
    before: async (site, other) => done(await other.preview({ ...by, pages: ['plain'] })),
    state: 'conflict',
    says: /^Another preview was saved while this migration was prepared\. Prepare it again/,
  },
  'the write got no answer': {
    before: async (site) => {
      site.memory.injectFault({ op: 'putIfMatch', key: 'refs/preview.json', when: 'before', kind: 'ambiguous' });
      site.memory.injectFault({ op: 'get', key: 'refs/preview.json', when: 'before', kind: 'unavailable' });
    },
    state: 'commit_unknown',
    says: /run recover\(\)/,
  },
};
for (const [how, { before, state, says }] of Object.entries(NOT_LANDED)) {
  test(`a migration preview that did not land, ${how}: its message is its own`, T, async () => {
    const site = await pathSite();
    const other = await site.another();
    try {
      await previewed(site);
      done(await publish(site, ['signs', 'plain']));
      await site.editor.replace(site.item, await picture(44, 22, GREEN));
      await site.workspace.write('styles/styles.css', '/* new */\n');
      await site.workspace.commit('new code');
      const { codeRelease } = await site.publisher.prepareCode(by);
      site.armed.preview = () => before(site, other);
      const result = await site.publisher.prepareMigration({ ...by, codeRelease });
      assert.equal(result.state, state, JSON.stringify(result));
      assert.match(result.message, says);
      assert.doesNotMatch(result.message, /other pictures|page\(s\) built/);
    } finally {
      other.close();
      await site.close();
    }
  });
}

/** What an author may do to a page after its review, each a changed occurrence. */
const EDITS = {
  'one more picture': '![](asset:signs/arm)\n\n![My words](asset:signs/arm)\n\n![Third](asset:signs/arm)',
  'one picture fewer': '![](asset:signs/arm)',
  'another item in its place': '![](asset:signs/leg)\n\n![My words](asset:signs/arm)',
};
for (const [edit, body] of Object.entries(EDITS)) {
  for (const name of ['a reviewed publication', 'a reviewed publication while new code waits']) {
    test(`${name}, ${edit} since the review: refused`, T, async () => {
      const site = await pathSite();
      try {
        await site.editor.create('signs/leg', await picture(30, 30, GREEN), { en: 'A leg.' });
        const [, start] = await PATHS[name].prepare(site);
        await site.write('signs', body);
        const refused = await start();
        assert.equal(codeOf(refused), 'PUBLISH_PREVIEW_CHANGED', JSON.stringify(refused));
        assert.equal((await site.entries('live')).signs, undefined);
        if (edit === 'one more picture') assert.match(JSON.stringify(refused), /does not have there/);
      } finally {
        await site.close();
      }
    });
  }
}

test('a page with a picture that the reviewed preview does not have is refused as not previewed', T, async () => {
  const site = await pathSite();
  try {
    const preview = await previewed(site);
    await site.write('late', '![](asset:signs/arm)');
    const refused = await publish(site, ['late'], preview);
    assert.equal(codeOf(refused), 'PUBLISH_NOT_PREVIEWED', JSON.stringify(refused));
  } finally {
    await site.close();
  }
});

test('an item in the trash is bound by no migration and no publication without a preview', T, async () => {
  const site = await pathSite();
  try {
    await site.editor.move(site.item, 'signs/left-arm');
    await previewed(site);
    done(await publish(site, ['signs', 'plain']));
    await site.editor.trash(site.item);
    for (const name of ['signs/left-arm', 'signs/arm', `~${site.item}`]) {
      await site.write('late', `![x](asset:${name})`);
      const refused = await publish(site, ['late']);
      assert.equal(refused.state, 'failed');
      assert.match(JSON.stringify(refused), /CONTENT_ASSET_TRASHED/);
      assert.ok(JSON.stringify(refused).includes(`foliwake asset restore ${typed(name)}\``), JSON.stringify(refused));
    }
    await site.write('plain', 'Changed.');
    done(await publish(site, ['plain']));
    const after = await site.entries('live');
    assert.deepEqual(Object.keys(after.signs.metadata.assets.versions), [`${site.item}@1`], 'a live page stays');
    // New code builds the live pages again, and so asks for what they name.
    await site.workspace.write('styles/styles.css', '/* the new code */\n');
    await site.workspace.commit('new code');
    const { codeRelease } = await site.publisher.prepareCode(by);
    const migrated = await site.publisher.prepareMigration({ ...by, codeRelease });
    assert.equal(migrated.state, 'failed');
    assert.match(JSON.stringify(migrated), /CONTENT_ASSET_TRASHED/);
    await site.editor.restore(site.item);
    done(await publish(site, ['late']));
  } finally {
    await site.close();
  }
});

test('a rollback to a picture in the trash: other code goes live, and only a rebuild is refused', T, async () => {
  const site = await pathSite();
  try {
    const { prepare } = PATHS['a full rollback'];
    const [expected, rollBack] = await prepare(site);
    await site.editor.trash(site.item);
    done(await rollBack());
    await site.workspace.write('styles/styles.css', '/* the new code */\n');
    await site.workspace.commit('new code');
    const { codeRelease } = await site.publisher.prepareCode(by);
    const rebuilt = await site.publisher.prepareMigration({ ...by, codeRelease });
    assert.equal(rebuilt.state, 'failed');
    assert.match(JSON.stringify(rebuilt), /CONTENT_ASSET_TRASHED/);
    const live = async () => (await site.json('refs/live.json')).site_release;
    const before = await live();
    done(await site.publisher.promoteCode({ ...by, codeRelease }));
    assert.notEqual(await live(), before);
    await assertLiveAs(site, expected);
  } finally {
    await site.close();
  }
});

/** New code, prepared and rebuilt as a migration preview of the live pages. */
async function migration(site, text) {
  await site.workspace.write('styles/styles.css', text);
  await site.workspace.commit(text);
  const { codeRelease } = await site.publisher.prepareCode(by);
  const prepared = await site.publisher.prepareMigration({ ...by, codeRelease });
  done(prepared);
  return prepared;
}

test('the migration review names live pages whose pictures changed, and only those', T, async () => {
  const site = await pathSite();
  try {
    await site.write('town', '![Town](asset:maps/town)');
    await site.editor.create('maps/town', await picture(30, 30, GREEN));
    done(await publish(site, ['signs', 'town', 'plain']));
    const same = await migration(site, '/* one */\n');
    assert.deepEqual((await site.publisher.reviewMigration(same.siteRelease)).picturesChanged, []);
    assert.doesNotMatch(same.message, /other pictures/);
    for (const change of ['a new version', 'an edited alt text']) {
      await CHANGES[change].apply(site);
      const prepared = await migration(site, `/* ${change} */\n`);
      const { picturesChanged } = await site.publisher.reviewMigration(prepared.siteRelease);
      assert.deepEqual(picturesChanged, ['signs'], change);
      assert.match(prepared.message, /other pictures of the media catalog than live does, review them: signs\./);
      done(await site.publisher.commitMigration({ ...by, preview: prepared.siteRelease }));
    }
  } finally {
    await site.close();
  }
});

test('a migration commit does not replace a newer picture that went live since it was prepared', T, async () => {
  const site = await pathSite();
  try {
    done(await publish(site, ['signs']));
    const prepared = await migration(site, '/* new */\n');
    await site.editor.replace(site.item, await picture(44, 22, GREEN));
    done(await publish(site, ['signs']));
    const refused = await site.publisher.commitMigration({ ...by, preview: prepared.siteRelease });
    assert.equal(codeOf(refused), 'PUBLISH_SUPERSEDED', JSON.stringify(refused));
  } finally {
    await site.close();
  }
});
