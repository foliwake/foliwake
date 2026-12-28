// Publishing pages that link files of the media catalog (docs/contracts/media-catalog.md §7.2, §7.4): what was reviewed
// goes live whatever the catalog says since, the files are apart from the limits of a page's own data files, and no
// release is made with a file that what delivers the site cannot send.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { test } from 'node:test';

import { createMemoryStore } from '../../dist/store/memory.js';
import { MOVING_SQUARE } from '../helpers/video.js';
import { T, assetSite, codeOf, done, faultyStore, previewed } from './asset-site.js';

const by = { requestedBy: 'test' };
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const MP3 = { kind: 'audio', ext: 'mp3' };
const MB = 1024 * 1024;
const FIRST = Buffer.from('ID3-first');
const SECOND = Buffer.from('ID3-the second');
const PAGES = { talk: '[Listen](asset:voice/talk)', plain: 'No files.', extra: 'None here.' };
const publish = (site, pages, preview) =>
  site.publisher.publish({ ...by, pages, ...(preview ? { expect: { preview } } : {}) });

async function talkSite(options) {
  const { store, faults } = faultyStore(createMemoryStore());
  const site = await assetSite({ pages: PAGES, store, options });
  const item = await site.editor.createFile('voice/talk', FIRST, MP3);
  return Object.assign(site, { item, faults });
}

async function newCode(site) {
  await site.workspace.write('styles/styles.css', '/* the new code */\n');
  await site.workspace.commit('new code');
  const code = await site.publisher.prepareCode(by);
  done(code);
  return code.codeRelease;
}

const AFTER_THE_REVIEW = {
  'a new version': (site) => site.editor.replaceFile(site.item, SECOND, { ext: 'mp3' }),
  'a renamed item': (site) => site.editor.move(site.item, 'voice/other'),
  'the item put in the trash': (site) => site.editor.trash(site.item),
};
for (const [change, apply] of Object.entries(AFTER_THE_REVIEW)) {
  test(`a reviewed publication after ${change}: the file and the name of the review go live`, T, async () => {
    const site = await talkSite();
    try {
      const preview = await previewed(site);
      const { talk: reviewed } = await site.entries('preview');
      await apply(site);
      done(await publish(site, ['talk'], preview));
      const { talk } = await site.entries('live');
      assert.deepEqual(talk.metadata, reviewed.metadata);
      assert.deepEqual(talk.media, [`media/${sha(FIRST)}.mp3`]);
      assert.match(await site.body(talk, ''), /data-file-name="talk\.mp3"/);
    } finally {
      await site.close();
    }
  });
}

test('a video goes live as any file of the catalog does, and an earlier mp4 to download stays that', T, async () => {
  const site = await assetSite({ pages: { talk: 'Nothing yet.' }, store: createMemoryStore() });
  try {
    await site.editor.createFile('films/turn', MOVING_SQUARE, { kind: 'video', ext: 'mp4' });
    await site.editor.createFile('films/old', MOVING_SQUARE, { kind: 'file', ext: 'fwdl', original: 'mp4' });
    await site.write('talk', '[Watch](asset:films/turn) [Save](asset:films/old)');
    done(await publish(site, ['talk'], await previewed(site)));
    const { talk } = await site.entries('live');
    const hash = sha(MOVING_SQUARE);
    assert.deepEqual([...talk.media].sort(), [`media/${hash}.fwdl`, `media/${hash}.mp4`]);
    const rows = Object.values(talk.metadata.files).map(({ ext, kind, type }) => [ext, kind, type]);
    assert.deepEqual(rows.sort(), [
      ['fwdl', 'file', 'application/octet-stream'],
      ['mp4', 'video', 'video/mp4'],
    ]);
    const body = await site.body(talk, '');
    assert.ok(
      body.includes(`<a href="/media/${hash}.mp4" type="video/mp4" data-file="video" data-file-name="turn.mp4">`),
    );
    assert.match(
      body,
      /\.fwdl" type="application\/octet-stream" data-file="file" data-file-name="old\.mp4" download="old/,
    );
  } finally {
    await site.close();
  }
});

test('the next preview has the new version; a full rollback brings the earlier one back', T, async () => {
  const site = await talkSite();
  try {
    done(await publish(site, ['talk']));
    const { site_release: to } = await site.json('refs/live.json');
    await site.editor.replaceFile(site.item, SECOND, { ext: 'mp3' });
    done(await publish(site, ['talk'], await previewed(site)));
    assert.deepEqual((await site.entries('live')).talk.media, [`media/${sha(SECOND)}.mp3`]);
    done(await site.publisher.rollback({ ...by, to }));
    assert.deepEqual((await site.entries('live')).talk.media, [`media/${sha(FIRST)}.mp3`]);
  } finally {
    await site.close();
  }
});

test('a file that is gone before the live write: nothing goes live', T, async () => {
  const site = await talkSite();
  try {
    const preview = await previewed(site);
    site.faults.set(`media/${sha(FIRST)}.mp3`, 'missing');
    const result = await publish(site, ['talk'], preview);
    assert.equal(codeOf(result), 'PUBLISH_BINDING_UNAVAILABLE', JSON.stringify(result));
    assert.match(JSON.stringify(result), /asset:voice\/talk/);
    assert.equal((await site.entries('live')).talk, undefined);
  } finally {
    await site.close();
  }
});

test('a migration carries the file, and names the page whose file is another than on live', T, async () => {
  const site = await talkSite();
  try {
    done(await publish(site, ['talk']));
    await site.editor.replaceFile(site.item, SECOND, { ext: 'mp3' });
    const migration = await site.publisher.prepareMigration({ ...by, codeRelease: await newCode(site) });
    done(migration);
    assert.match(migration.message, /Link other files .* review them: talk\./);
    done(await site.publisher.commitMigration({ ...by, preview: migration.siteRelease }));
    assert.deepEqual((await site.entries('live')).talk.media, [`media/${sha(SECOND)}.mp3`]);
  } finally {
    await site.close();
  }
});

/** The setting `files` with small limits: one file and all files of a release. */
const LIMITS = { audio: { maxBytes: 10, siteMaxBytes: 10, ceilingBytes: 50 * MB } };
const SMALL = { allow: [], maxReleaseBytes: 20, limits: LIMITS };

test('files of the catalog are apart from the limits of a site and of a release; data files are not', T, async () => {
  const site = await talkSite({ data: SMALL });
  try {
    const long = Buffer.from('ID3-longer than every limit of the site');
    await site.editor.createFile('voice/long', long, MP3);
    await site.write('talk', '[Listen](asset:voice/long)');
    done(await publish(site, ['talk'], await previewed(site)));
    await mkdir(site.workspace.file('content/voice'));
    await site.workspace.write('content/voice/long.mp3', long);
    await site.reopen({ data: { ...SMALL, limits: undefined } });
    await site.write('extra', '[The same bytes](./voice/long.mp3)');
    const refused = await publish(site, ['extra']);
    assert.equal(codeOf(refused), 'PUBLISH_DATA_LIMIT', JSON.stringify(refused));
    assert.match(JSON.stringify(refused), new RegExp(`\\(${long.length} bytes\\)`), 'its own bytes, once');
  } finally {
    await site.close();
  }
});

/** A Worker that delivers files of up to 1 MB. */
const CEILING = { deliveryCeiling: { maxBytes: MB, isStated: true } };
const LARGE = { ...MP3, size: 2 * MB };
const SAYS = /The file .* is 2 MB \(2097152 bytes\), and the Worker .* sends files of at most 1 MB \(1048576 bytes\)/;

function assertUndeliverable(result, name) {
  assert.equal(codeOf(result), 'PUBLISH_DATA_LIMIT', JSON.stringify(result));
  const message = result.message ?? result.error.message;
  assert.match(message, SAYS);
  assert.match(message, /"maxAssetBytes"/);
  assert.ok(message.includes(name), message);
}

/** A site that links a file of 2 MB; the store is told to have it. */
async function largeSite(options) {
  const site = await talkSite(options);
  await site.editor.createFile('video/tour', Buffer.from('ID3-large'), LARGE);
  site.faults.set(`media/${sha('ID3-large')}.mp3`, Buffer.alloc(LARGE.size));
  await site.write('talk', '[Watch](asset:video/tour)');
  return site;
}

test(
  'a file larger than the site delivers: the preview and a publication without one name it as written',
  T,
  async () => {
    const site = await largeSite(CEILING);
    try {
      assertUndeliverable(await site.publisher.preview(by), '"asset:video/tour"');
      assertUndeliverable(await publish(site, ['talk']), '"asset:video/tour"');
      const code = await newCode(site);
      assertUndeliverable(
        await site.publisher.prepareMigration({ ...by, codeRelease: code, add: ['talk'] }),
        '"asset:video/tour"',
      );
      assert.equal(await site.json('refs/preview.json'), null);
    } finally {
      await site.close();
    }
  },
);

test('the limit holds for every release made, also of pages that were prepared under none', T, async () => {
  const site = await largeSite();
  try {
    const preview = await previewed(site);
    await site.reopen(CEILING);
    assertUndeliverable(await publish(site, ['talk'], preview), '"asset:video/tour"');
    assertUndeliverable(await site.publisher.preview({ ...by, pages: ['plain'] }), 'the page "talk"');
    await site.reopen();
    done(await publish(site, ['talk'], preview));
    await site.reopen(CEILING);
    assertUndeliverable(await publish(site, ['plain']), 'the page "talk"');
  } finally {
    await site.close();
  }
});

test('a migration that was reviewed under no limit is not committed under one', T, async () => {
  const site = await largeSite();
  try {
    const migration = await site.publisher.prepareMigration({ ...by, codeRelease: await newCode(site), add: ['talk'] });
    done(migration);
    await site.reopen(CEILING);
    const commit = await site.publisher.commitMigration({ ...by, preview: migration.siteRelease });
    assertUndeliverable(commit, 'the page "talk"');
    assert.equal((await site.entries('live')).talk, undefined);
  } finally {
    await site.close();
  }
});

test('a publication that rebases onto a release with a larger file is refused', T, async () => {
  let before = null;
  const hooks = {
    beforeCas: async (intent) => {
      if (intent.channel !== 'live') return;
      const run = before;
      before = null;
      await run?.();
    },
  };
  const site = await largeSite({ ...CEILING, hooks });
  try {
    const other = await site.another({ deliveryCeiling: null });
    before = async () => done(await other.publish({ ...by, pages: ['talk'] }));
    try {
      assertUndeliverable(await publish(site, ['plain']), 'the page "talk"');
      assert.equal((await site.entries('live')).plain, undefined);
    } finally {
      other.close();
    }
  } finally {
    await site.close();
  }
});

test('a preview says once that the files of a restricted page are public', T, async () => {
  const site = await talkSite();
  try {
    await site.workspace.write('access.yaml', 'version: 1\nallow: ["/plain"]\n');
    await site.workspace.commit('access rules');
    const code = await site.publisher.prepareCode(by);
    done(code);
    done(await site.publisher.promoteCode({ ...by, codeRelease: code.codeRelease }));
    const preview = await site.publisher.preview(by);
    done(preview);
    assert.match(preview.message, /restricted, and the files .* are not: .*: talk\.$/);
    await site.write('talk', 'No file.');
    assert.doesNotMatch((await site.publisher.preview(by)).message ?? '', /restricted/);
    await site.write('talk', PAGES.talk);
    const migration = await site.publisher.prepareMigration({ ...by, codeRelease: await newCode(site), add: ['talk'] });
    done(migration);
    assert.match(migration.message, /restricted, and the files .*: talk\.$/);
  } finally {
    await site.close();
  }
});

const RESTRICTED = /restricted, and the files .* are not/;

/** Makes `access.yaml` with these open paths the rules of new code; returns its release, not live yet. */
async function accessCode(site, allow) {
  await site.workspace.write('access.yaml', `version: 1\nallow: ${JSON.stringify(allow)}\n`);
  await site.workspace.commit('access rules');
  const code = await site.publisher.prepareCode(by);
  done(code);
  return code.codeRelease;
}

test('without access.yaml every page of a Worker is restricted; of another delivery that is not known', T, async () => {
  const site = await talkSite({ deliveryCeiling: { maxBytes: 100 * MB, isStated: false } });
  try {
    const onWorker = await site.publisher.preview(by);
    done(onWorker);
    assert.match(onWorker.message, /restricted, and the files .* are not: .*: talk\.$/);
    await site.reopen({ deliveryCeiling: null });
    assert.doesNotMatch((await site.publisher.preview(by)).message ?? '', RESTRICTED);
  } finally {
    await site.close();
  }
});

test(
  'the rules that count are those of the code the preview names, also with other code to compile by',
  T,
  async () => {
    const site = await talkSite();
    try {
      const closing = await accessCode(site, ['/plain']);
      const compiled = await site.publisher.preview({ ...by, compilationCode: closing });
      done(compiled);
      assert.doesNotMatch(compiled.message ?? '', RESTRICTED, 'live code closes nothing');
      done(await site.publisher.promoteCode({ ...by, codeRelease: closing }));
      const opening = await accessCode(site, ['/**']);
      const reopened = await site.publisher.preview({ ...by, compilationCode: opening });
      assert.match(reopened.message, RESTRICTED, 'live code closes the page');
    } finally {
      await site.close();
    }
  },
);

test('code that goes live while a preview is written decides what the preview says', T, async () => {
  let first = null;
  const beforeCas = async (intent) => {
    if (intent.channel !== 'preview') return;
    const run = first;
    first = null;
    await run?.();
  };
  const site = await talkSite({ hooks: { beforeCas } });
  const other = await site.another({});
  try {
    done(await site.publisher.preview(by));
    await site.workspace.write('access.yaml', 'version: 1\nallow: ["/plain"]\n');
    const sourceRevision = `git:${await site.workspace.commit('access rules')}`;
    const { codeRelease } = await site.publisher.prepareCode(by);
    first = async () => {
      done(await other.promoteCode({ ...by, codeRelease, sourceRevision }));
      done(await other.preview({ ...by, pages: ['plain'] }));
    };
    const late = await site.publisher.preview({ ...by, pages: ['talk'] });
    done(late);
    assert.match(late.message, RESTRICTED);
  } finally {
    other.close();
    await site.close();
  }
});

test('of many restricted pages the first twenty are named, and how many more there are', T, async () => {
  const site = await talkSite({ deliveryCeiling: { maxBytes: 100 * MB, isStated: false } });
  try {
    for (let n = 10; n < 32; n++) await site.write(`many-${n}`, PAGES.talk);
    const { message } = await site.publisher.preview(by);
    assert.match(message, /: many-10, many-11, .*many-29 and 3 more\.$/);
  } finally {
    await site.close();
  }
});
