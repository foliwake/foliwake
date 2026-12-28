// What must hold of the files of the media catalog in every release that is made (docs/contracts/media-catalog.md
// §7.2, §7.4), whoever prepared the pages that link them: the store has each at its size, no file is read whole, and
// each can be delivered as the site is set up now, also when a prepared operation is sent again.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { test } from 'node:test';

import { createMemoryStore } from '../../dist/store/memory.js';
import { T, assetSite, codeOf, done, faultyStore, previewed } from './asset-site.js';

const by = { requestedBy: 'test' };
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const MP3 = { kind: 'audio', ext: 'mp3' };
const TALK = Buffer.from('ID3-the talk');
const KEY = `media/${sha(TALK)}.mp3`;
const LINK = '[Listen](asset:voice/talk)';
const PAGES = { talk: LINK, plain: 'No files.' };
const messageOf = (result) => result.message ?? result.error.message;
const publish = (site, pages) => site.publisher.publish({ ...by, pages });

/** A site whose page `talk` links one recording; the requests of its store, and faults to put in its answers. */
async function talkSite({ pages = PAGES, options, wrap = (store) => store } = {}) {
  const memory = createMemoryStore();
  const { store, faults } = faultyStore(wrap(memory));
  const site = await assetSite({ pages, store, options });
  await site.editor.createFile('voice/talk', TALK, MP3);
  const requests = (from = 0) => memory.log.slice(from).filter(([, key]) => key === KEY);
  return Object.assign(site, { faults, requests, mark: () => memory.log.length });
}

async function withSite(options, run) {
  const site = await talkSite(options);
  try {
    await run(site);
  } finally {
    await site.close();
  }
}

async function newCode(site, text = '/* the new code */\n') {
  await site.workspace.write('styles/styles.css', text);
  await site.workspace.commit('new code');
  const code = await site.publisher.prepareCode(by);
  done(code);
  return code.codeRelease;
}

const BROKEN = { gone: ['missing', /no longer holds its file/], cut: [Buffer.from('ID3'), /holds other bytes/] };
for (const [how, [fault, says]] of Object.entries(BROKEN)) {
  test(`a file that is ${how}: no preview keeps the page that links it, and no publication does`, T, async () => {
    await withSite({}, async (site) => {
      const first = await previewed(site);
      site.faults.set(KEY, fault);
      const kept = await site.publisher.preview({ ...by, pages: ['plain'] });
      assert.equal(codeOf(kept), 'PUBLISH_BINDING_UNAVAILABLE', JSON.stringify(kept));
      assert.match(messageOf(kept), says);
      assert.match(messageOf(kept), /These pages of the release link it: talk\./);
      assert.equal((await site.json('refs/preview.json')).site_release, first);

      site.faults.clear();
      done(await publish(site, ['talk']));
      site.faults.set(KEY, fault);
      const beside = await publish(site, ['plain']);
      assert.equal(codeOf(beside), 'PUBLISH_BINDING_UNAVAILABLE', JSON.stringify(beside));
      assert.equal((await site.entries('live')).plain, undefined);
      const fromLive = await site.publisher.preview({ ...by, pages: ['plain'] });
      assert.equal(codeOf(fromLive), 'PUBLISH_BINDING_UNAVAILABLE', JSON.stringify(fromLive));
      done(await site.publisher.unpublish({ ...by, pages: ['talk'] }));
    });
  });
}

test('pages that wait on new code keep a page only with its file', T, async () => {
  await withSite({}, async (site) => {
    const migration = { ...by, codeRelease: await newCode(site), add: ['talk', 'plain'] };
    done(await site.publisher.prepareMigration(migration));
    site.faults.set(KEY, 'missing');
    const update = await site.publisher.preview({ ...by, pages: ['plain'] });
    assert.equal(codeOf(update), 'PUBLISH_BINDING_UNAVAILABLE', JSON.stringify(update));
  });
});

test('a preview that is composed again since another came first asks for the files again', T, async () => {
  let first = null;
  const beforeCas = async () => {
    const run = first;
    first = null;
    await run?.();
  };
  await withSite({ options: { hooks: { beforeCas } } }, async (site) => {
    await previewed(site);
    const other = await site.another({});
    try {
      first = async () => {
        done(await other.preview({ ...by, pages: ['plain'] }));
        site.faults.set(KEY, 'missing');
      };
      const late = await site.publisher.preview({ ...by, pages: ['talk'] });
      assert.equal(first, null, 'the other one was written first');
      assert.equal(codeOf(late), 'PUBLISH_BINDING_UNAVAILABLE', JSON.stringify(late));
    } finally {
      other.close();
    }
  });
});

test('a preview asks for a file once, for its size only, however many of its pages link it', T, async () => {
  await withSite({ pages: { ...PAGES, again: `${LINK} ${LINK}`, more: LINK } }, async (site) => {
    let from = site.mark();
    await previewed(site);
    assert.deepEqual(site.requests(from), [['head', KEY]]);
    from = site.mark();
    await previewed(site, ['more']);
    assert.deepEqual(site.requests(from), [['head', KEY]], 'also with the kept pages');
    done(await publish(site, ['talk', 'again']));
    from = site.mark();
    await previewed(site);
    assert.deepEqual(site.requests(from), [['head', KEY]], 'also with copies of live');
  });
});

test('a file of a block that the code cannot build does not stop the preview', T, async () => {
  const unknown = `:::player\n\n${LINK}\n\n:::`;
  await withSite({ options: { deliveryCeiling: { maxBytes: 5, isStated: true } } }, async (site) => {
    const blocks = { tip: { label: { en: 'Tip' }, fields: [{ name: 'body', type: 'text', max: null }] } };
    await mkdir(site.workspace.file('components/tip'), { recursive: true });
    await site.workspace.write('components/tip/tip.json', JSON.stringify(blocks.tip));
    const code = await newCode(site);
    done(await site.publisher.promoteCode({ ...by, codeRelease: code }));
    site.faults.set(KEY, 'missing');
    await site.write('talk', unknown, 'authoring: blocks-v2\n');
    await previewed(site);
    const { talk } = await site.entries('preview');
    assert.deepEqual(talk.metadata.problems, ['BLOCKS_UNKNOWN']);
    assert.deepEqual([talk.media, talk.metadata.files, talk.metadata.assets], [[], undefined, undefined]);
  });
});

/** The store without some of its operations; `state.without` says which now. */
function lacking(state) {
  return (store) =>
    new Proxy(store, {
      get(target, property) {
        if (state.without === property) return undefined;
        const value = target[property];
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
}

test('where stored bytes are compared, a file is hashed as it streams, or refused; never read whole', T, async () => {
  const state = { without: null };
  await withSite({ wrap: lacking(state) }, async (site) => {
    const codeRelease = await newCode(site);
    const migration = await site.publisher.prepareMigration({ ...by, codeRelease, add: ['talk'] });
    done(migration);
    const commit = { ...by, preview: migration.siteRelease };
    state.without = 'getStream';
    const refused = await site.publisher.commitMigration(commit);
    assert.equal(codeOf(refused), 'PUBLISH_BINDING_UNAVAILABLE', JSON.stringify(refused));
    assert.match(messageOf(refused), /cannot send a file in pieces, and such a file is never read whole/);
    state.without = null;
    done(await site.publisher.commitMigration(commit));

    await site.reopen({ verifyExisting: true });
    state.without = 'getStream';
    const checked = await site.publisher.preview(by);
    done(checked); // prepared again: only its size is asked for
    const kept = await site.publisher.preview({ ...by, pages: ['plain'] });
    assert.equal(codeOf(kept), 'PUBLISH_BINDING_UNAVAILABLE', JSON.stringify(kept));
    state.without = null;
    done(await site.publisher.preview({ ...by, pages: ['plain'] }));

    const reads = new Set(site.requests().map(([operation]) => operation));
    assert.deepEqual([...reads].sort(), ['getStream', 'head', 'putCreateOnly']);
  });
});

test('a preview that another server made is kept only by a store that streams', T, async () => {
  const state = { without: null };
  await withSite({ wrap: lacking(state) }, async (site) => {
    await previewed(site);
    const other = await site.another();
    try {
      state.without = 'getStream';
      const kept = await other.preview({ ...by, pages: ['plain'] });
      assert.equal(codeOf(kept), 'PUBLISH_BINDING_UNAVAILABLE', JSON.stringify(kept));
      state.without = null;
      done(await other.preview({ ...by, pages: ['plain'] }));
      assert.ok(site.requests().every(([operation]) => !['get', 'getIfNoneMatch'].includes(operation)));
    } finally {
      other.close();
    }
  });
});

class Crash extends Error {}

/** A Worker that sends less than the recording. */
const LOWERED = { deliveryCeiling: { maxBytes: TALK.length - 1, isStated: true } };

/** A site whose process stops right before it sends the reference write of the operation `run`. */
async function stoppedBeforeCommit(run, check) {
  const crash = { isArmed: false };
  const beforeCas = async () => {
    if (!crash.isArmed) return;
    crash.isArmed = false;
    throw new Crash('stopped');
  };
  await withSite({ options: { hooks: { beforeCas } } }, async (site) => {
    const start = await run(site);
    crash.isArmed = true;
    await assert.rejects(start(), Crash);
    await check(site);
  });
}

const PREPARED = {
  'a preview': async (site) => {
    await previewed(site, ['plain']);
    return () => site.publisher.preview(by);
  },
  'a publication': async (site) => () => publish(site, ['talk']),
  'a publication beside a page with the file': async (site) => {
    done(await publish(site, ['talk']));
    return () => publish(site, ['plain']);
  },
  'a migration': async (site) => {
    const codeRelease = await newCode(site);
    const migration = await site.publisher.prepareMigration({ ...by, codeRelease, add: ['talk'] });
    done(migration);
    return () => site.publisher.commitMigration({ ...by, preview: migration.siteRelease });
  },
};
for (const [what, run] of Object.entries(PREPARED)) {
  const recovered = async (site) => (await site.publisher.recover()).operations.at(-1);
  const generations = async (site) => [
    (await site.json('refs/live.json')).generation,
    (await site.json('refs/preview.json'))?.generation,
  ];

  test(`${what} that recovery sends again: refused when the limit was lowered since`, T, async () => {
    await stoppedBeforeCommit(run, async (site) => {
      const before = await generations(site);
      await site.reopen({ ...LOWERED, hooks: {} });
      const operation = await recovered(site);
      assert.equal(operation.state, 'failed', JSON.stringify(operation));
      assert.equal(codeOf(operation), 'PUBLISH_DATA_LIMIT', JSON.stringify(operation));
      assert.match(messageOf(operation), /the page "talk"/);
      assert.deepEqual(await generations(site), before);
    });
  });

  test(`${what} that recovery sends again: refused when a file is gone since, else committed`, T, async () => {
    await stoppedBeforeCommit(run, async (site) => {
      await site.reopen({ hooks: {} });
      site.faults.set(KEY, 'missing');
      assert.equal(codeOf(await recovered(site)), 'PUBLISH_BINDING_UNAVAILABLE');
    });
    await stoppedBeforeCommit(run, async (site) => {
      await site.reopen({ hooks: {} });
      const from = site.mark();
      done(await recovered(site));
      assert.deepEqual(site.requests(from), [['head', KEY]], 'asked for once, by its size');
    });
  });
}

test('a full preview that gets a new parent in recovery is held to the limit of now', T, async () => {
  await stoppedBeforeCommit(PREPARED['a preview'], async (site) => {
    const other = await site.another();
    try {
      await site.write('talk', 'Nothing.');
      done(await other.preview(by));
    } finally {
      other.close();
    }
    await site.reopen({ ...LOWERED, hooks: {} });
    const operation = (await site.publisher.recover()).operations.at(-1);
    assert.equal(codeOf(operation), 'PUBLISH_DATA_LIMIT', JSON.stringify(operation));
    const { talk } = await site.entries('preview');
    assert.equal(talk.metadata.files, undefined, 'the preview of the other server stays');
  });
});
