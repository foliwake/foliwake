// Every way a page that names pictures of the media catalog goes live (docs/contracts/media-catalog.md §7.4), each up
// to the moment something may change behind its back, and what may change. Not a test file: asset-publish.test.js runs
// every path with every change.
import assert from 'node:assert/strict';

import { objectKeyOf } from '../../dist/catalog/index.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { ORIGINAL_FAULTS, assetSite, done, faultyStore, picture, previewed } from './asset-site.js';

const by = { requestedBy: 'test' };
const RED = { r: 200, g: 10, b: 10 };
const BLUE = { r: 10, g: 10, b: 200 };
/** One page with two uses of one picture: the item's alt text, and the author's own. */
const SIGNS = '![](asset:signs/arm)\n\n![My words](asset:signs/arm)';

export const usesKeyOf = ({ metadata }) =>
  `bindings/v1/assets/uses/${metadata.assets.uses.slice('sha256:'.length)}.json`;

/** The next live write of `kind` is lost before it lands, and the reference is unreadable right after. */
function lose(memory, kind) {
  return (intent) => {
    if (intent.kind !== kind) return false;
    memory.injectFault({ op: 'putIfMatch', key: 'refs/live.json', when: 'before', kind: 'ambiguous' });
    memory.injectFault({ op: 'get', key: 'refs/live.json', when: 'before', kind: 'unavailable' });
    return true;
  };
}

/**
 * A site whose page `signs` shows one picture twice; `plain` and `extra` show none. `late`: runs once, between the
 * preparation of the next operation and its live write. `last`: runs after the last check, right before each live
 * write. `losing`: the kind whose next live write is lost. `preview`: runs once, right before the next preview write.
 */
export async function pathSite() {
  const memory = createMemoryStore();
  const { store, faults } = faultyStore(memory);
  const armed = { late: null, last: null, losing: null, preview: null };
  const hooks = {
    afterPrepared: async (intent) => {
      const { late } = armed;
      if (intent.channel !== 'live' || late === null) return;
      armed.late = null;
      await late(intent);
    },
    beforeCas: async (intent) => {
      if (intent.channel === 'preview') return beforePreview();
      await armed.last?.();
      if (armed.losing !== null && lose(memory, armed.losing)(intent)) armed.losing = null;
    },
  };
  const beforePreview = async () => {
    const { preview } = armed;
    armed.preview = null;
    await preview?.();
  };
  const pages = { signs: SIGNS, plain: 'No pictures.', extra: 'None here.' };
  const site = await assetSite({ pages, store, options: { hooks } });
  const item = await site.editor.create('signs/arm', await picture(40, 20, RED), { en: 'An arm.' });
  const version = (await site.editor.itemOf(item)).versions[0];
  return Object.assign(site, { armed, faults, item, memory, version });
}

export const publish = (site, pages, preview) =>
  site.publisher.publish({ ...by, pages, ...(preview ? { expect: { preview } } : {}) });

/** A migration to new code, prepared as the preview: `signs` joins `plain`, which is live. */
async function migrated(site) {
  done(await publish(site, ['plain']));
  await site.workspace.write('styles/styles.css', '/* the new code */\n');
  await site.workspace.commit('new code');
  const code = await site.publisher.prepareCode(by);
  done(code);
  const migration = await site.publisher.prepareMigration({ ...by, codeRelease: code.codeRelease, add: ['signs'] });
  done(migration);
  return migration.siteRelease;
}

const commitMigration = (site, preview) => site.publisher.commitMigration({ ...by, preview });

/** `signs` was live and is taken off; returns the release to go back to. */
async function leftLive(site) {
  const published = await publish(site, ['signs']);
  done(published);
  const live = await site.json('refs/live.json');
  done(await site.publisher.unpublish({ ...by, pages: ['signs'] }));
  return live.site_release;
}

const previewedSigns = async (site) => (await site.entries('preview')).signs;

/** The operation runs into a lost live write, `change` happens, and the recovery of a new publisher resolves it. */
async function recovered(site, kind, start, change) {
  site.armed.losing = kind;
  const unknown = await start();
  assert.equal(unknown.state, 'commit_unknown', JSON.stringify(unknown));
  await change();
  const before = site.publisher;
  await site.reopen();
  assert.notEqual(site.publisher, before);
  return (await site.publisher.recover()).operations[0];
}

/** The operation has prepared its pages, `change` happens, and it goes on. */
async function changedLate(site, start, change) {
  site.armed.late = change;
  const result = await start();
  assert.equal(site.armed.late, null, 'the change came between the preparation and the live write');
  return result;
}

/** Another publication lands right before the first live write, which is lost; `change` happens; it rebases. */
async function rebased(site, start, change) {
  const other = await site.another();
  const seen = [];
  site.armed.last = async () => {
    site.armed.last = null;
    done(await other.publish({ ...by, pages: ['extra'] }));
    seen.push('first write lost');
    site.armed.late = async (intent) => {
      assert.equal(intent.rebase_count, 1);
      seen.push('changed');
      await change();
    };
  };
  try {
    const result = await start();
    assert.deepEqual(seen, ['first write lost', 'changed']);
    return result;
  } finally {
    other.close();
  }
}

/**
 * Path → `prepare`, which brings the site up to the change and returns `[expected entry of signs, start]`, and `run`,
 * which starts the operation around the change. `rollback`: a full rollback, which needs no original.
 */
export const PATHS = {
  'a reviewed publication': {
    async prepare(site) {
      const preview = await previewed(site);
      return [await previewedSigns(site), () => publish(site, ['signs'], preview)];
    },
    run: async (_site, start, change) => (await change(), start()),
  },
  'a reviewed publication, changed right before its live write': {
    async prepare(site) {
      const preview = await previewed(site);
      return [await previewedSigns(site), () => publish(site, ['signs'], preview)];
    },
    run: changedLate,
  },
  'a reviewed publication while new code waits': {
    async prepare(site) {
      const preview = await migrated(site);
      return [await previewedSigns(site), () => publish(site, ['signs'], preview)];
    },
    run: async (_site, start, change) => (await change(), start()),
  },
  'a reviewed publication that rebases': {
    async prepare(site) {
      const preview = await previewed(site);
      return [await previewedSigns(site), () => publish(site, ['signs'], preview)];
    },
    run: rebased,
  },
  'the recovery of a reviewed publication': {
    async prepare(site) {
      const preview = await previewed(site);
      return [await previewedSigns(site), () => publish(site, ['signs'], preview)];
    },
    run: (site, start, change) => recovered(site, 'content_publish', start, change),
  },
  'the recovery of a reviewed publication while new code waits': {
    async prepare(site) {
      const preview = await migrated(site);
      return [await previewedSigns(site), () => publish(site, ['signs'], preview)];
    },
    run: (site, start, change) => recovered(site, 'content_publish', start, change),
  },
  'a publication without a preview': {
    async prepare(site) {
      await previewed(site); // the same catalog: what the publication resolves too
      return [await previewedSigns(site), () => publish(site, ['signs'])];
    },
    run: changedLate,
  },
  'a migration commit': {
    async prepare(site) {
      const preview = await migrated(site);
      return [await previewedSigns(site), () => commitMigration(site, preview)];
    },
    run: async (_site, start, change) => (await change(), start()),
  },
  'the recovery of a migration commit': {
    async prepare(site) {
      const preview = await migrated(site);
      return [await previewedSigns(site), () => commitMigration(site, preview)];
    },
    run: (site, start, change) => recovered(site, 'site_migration', start, change),
  },
  'a full rollback': {
    rollback: true,
    async prepare(site) {
      await previewed(site);
      const to = await leftLive(site);
      return [await previewedSigns(site), () => site.publisher.rollback({ ...by, to })];
    },
    run: async (_site, start, change) => (await change(), start()),
  },
  'the recovery of a full rollback': {
    rollback: true,
    async prepare(site) {
      await previewed(site);
      const to = await leftLive(site);
      return [await previewedSigns(site), () => site.publisher.rollback({ ...by, to })];
    },
    run: (site, start, change) => recovered(site, 'rollback_full', start, change),
  },
};

const original = (fault) => ({
  faulty: 'original',
  apply: (site) => site.faults.set(objectKeyOf(site.version), ORIGINAL_FAULTS[fault]),
});

/** Change → `apply`, and `faulty`: which object is then gone (absent: nothing is, and the path goes on as reviewed). */
export const CHANGES = {
  'a new version': { apply: async (site) => site.editor.replace(site.item, await picture(44, 22, BLUE)) },
  'an edited alt text': { apply: (site) => site.editor.editAlt(site.item, { en: 'Other words.' }) },
  'a renamed item': { apply: (site) => site.editor.move(site.item, 'signs/left-arm') },
  'the item put in the trash': { apply: (site) => site.editor.trash(site.item) },
  'the original gone': original('missing'),
  'other bytes in the place of the original': original('other bytes'),
  'the uses record gone': {
    faulty: 'uses',
    apply: (site, expected) => site.faults.set(usesKeyOf(expected), 'missing'),
  },
};
