// Links of pages to files of the media catalog, up to a preview (docs/contracts/media-catalog.md §6, §7): the HTML is
// that of a link to a data file beside the page, what the entry lists, and what is refused. How such pages go live:
// file-links-publish.test.js.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { after, before, test } from 'node:test';

import { createMemoryStore } from '../../dist/store/memory.js';
import { T, assetSite, codeOf, faultyStore, picture, previewed } from './asset-site.js';

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const MP3 = { kind: 'audio', ext: 'mp3' };
const PDF = { kind: 'file', ext: 'fwdl', original: 'pdf' };
const RECORDING = Buffer.from('ID3-the recording');
const MANUAL = Buffer.from('%PDF-1.7 the manual');
const DATA = { allow: [], maxReleaseBytes: 50 * 1024 * 1024 };

/** The links of a body, as they are written. */
const linksIn = (html) => html.match(/<a [^>]*>/g) ?? [];

let site;
let intro;
let manual;
before(async () => {
  site = await assetSite({ pages: { plain: 'No files.' } });
  intro = await site.editor.createFile('voice/intro-after', RECORDING, MP3);
  manual = await site.editor.createFile('manuals/engine', MANUAL, PDF);
  await site.editor.create('signs/arm', await picture(30, 20, { r: 1, g: 2, b: 3 }), 'An arm.');
});
after(() => site?.close());

const bodyOf = async (id) => site.body((await site.entries('preview'))[id]);

test('a recording: the HTML of a link to the same MP3 beside the page, on a site without `files`', T, async () => {
  const beside = await assetSite({ pages: { talk: '[Listen](./voice/intro-after.mp3)' }, options: { data: DATA } });
  try {
    await mkdir(beside.workspace.file('content/voice'));
    await beside.workspace.write('content/voice/intro-after.mp3', RECORDING);
    await previewed(beside);
    const local = await beside.body((await beside.entries('preview')).talk);
    await site.write('talk', '[Listen](asset:voice/intro-after)');
    await previewed(site);
    assert.equal(await bodyOf('talk'), local);
    const attributes = 'type="audio/mpeg" data-file="audio" data-file-name="intro-after.mp3"';
    assert.deepEqual(linksIn(local), [`<a href="/media/${sha(RECORDING)}.mp3" ${attributes}>`]);
  } finally {
    await beside.close();
  }
});

test('a file that is only downloaded has `download`, and the name its author gave it', T, async () => {
  await site.write('manual', '[Manual](asset:manuals/engine "The engine")');
  await previewed(site);
  const name = 'data-file="file" data-file-name="engine.pdf" download="engine.pdf"';
  const href = `/media/${sha(MANUAL)}.fwdl`;
  assert.deepEqual(linksIn(await bodyOf('manual')), [
    `<a href="${href}" title="The engine" type="application/octet-stream" ${name}>`,
  ]);
});

test('the entry lists the files, binds their versions and records each use beside the pictures', T, async () => {
  const body = [
    '![](asset:signs/arm) [Listen](asset:voice/intro-after)',
    `[Again][r] and [the manual](asset:~${manual})`,
    '[r]: asset:voice/intro-after',
  ];
  await site.write('mixed', body.join('\n\n'));
  await previewed(site);
  const { mixed } = await site.entries('preview');
  const rows = (await site.uses(mixed)).map(({ occ, as, use, to, took }) => [occ, as, use, to, took]);
  const [arm, ...files] = rows;
  assert.deepEqual([arm[0], arm[2], arm[4]], ['body:image:1', 'image', { alt: 'An arm.' }]);
  assert.deepEqual(files, [
    ['body:file:1', 'asset:voice/intro-after', 'file', `${intro}@1`, { name: 'intro-after.mp3' }],
    ['body:file:2', 'asset:voice/intro-after', 'file', `${intro}@1`, { name: 'intro-after.mp3' }],
    ['body:file:3', `asset:~${manual}`, 'file', `${manual}@1`, { name: `${manual}.pdf` }],
  ]);
  const recording = { sha256: sha(RECORDING), ext: 'mp3', kind: 'audio', bytes: RECORDING.length };
  const document = { sha256: sha(MANUAL), ext: 'fwdl', kind: 'file', bytes: MANUAL.length };
  assert.deepEqual(mixed.metadata.files, {
    [`asset:~${intro}@1`]: { ...recording, type: 'audio/mpeg' },
    [`asset:~${manual}@1`]: { ...document, type: 'application/octet-stream' },
  });
  const { versions } = mixed.metadata.assets;
  assert.deepEqual(versions[`${intro}@1`], { ...recording, class: 'media' });
  assert.deepEqual(versions[`${manual}@1`], { ...document, class: 'media', original: 'pdf' });
  const keys = [`media/${sha(RECORDING)}.mp3`, `media/${sha(MANUAL)}.fwdl`];
  assert.ok(keys.every((key) => mixed.media.includes(key)));
  assert.deepEqual(mixed.media, [...mixed.media].sort());
});

test('thirty recordings on one page: thirty links, each its own file, and the catalog read once', T, async () => {
  const names = Array.from({ length: 30 }, (_, n) => `voice/part-${n}`);
  for (const name of names) await site.editor.createFile(name, Buffer.from(`ID3-${name}`), MP3);
  await site.write('lesson', names.map((name) => `## ${name}\n\n[Listen](asset:${name})`).join('\n\n'));
  const reads = site.reads.catalog;
  await previewed(site, ['lesson']);
  assert.equal(site.reads.catalog, reads + 1);
  const { lesson } = await site.entries('preview');
  const hrefs = linksIn(await site.body(lesson)).map((tag) => /href="\/([^"]*)"/.exec(tag)[1]);
  assert.deepEqual(
    hrefs,
    names.map((name) => `media/${sha(`ID3-${name}`)}.mp3`),
  );
  assert.deepEqual(lesson.media, [...hrefs].sort());
  assert.equal((await site.uses(lesson)).at(-1).occ, 'body:file:30');
});

const LESSON = [
  '```component',
  'name: lesson',
  'lessonId: l',
  'steps:',
  '  - id: s',
  '    title: S',
  '    body: "[x](asset:voice/intro-after)"',
  '```',
].join('\n');

/** What is written → the code, and what the author reads. */
const REFUSED = {
  'a picture in a link': ['[x](asset:signs/arm)', 'CONTENT_ASSET_KIND', /is a picture, and a link takes a file/],
  'a file in the place of a picture': [
    '![x](asset:voice/intro-after)',
    'CONTENT_ASSET_KIND',
    /of the kind "audio", and an image is needed here/,
  ],
  'an unknown name': ['[x](asset:voice/intro)', 'CONTENT_ASSET_UNKNOWN', /has no item "asset:voice\/intro"/],
  'a name of no form': ['[x](asset:Voice/Intro.mp3)', 'CONTENT_ASSET_INVALID', /is not a reference/],
  'the scheme in other letters': ['[x](Asset:voice/intro-after)', 'CONTENT_URL_SCHEME', /in lower case/],
  'an item in the trash': [
    '[x](asset:voice/gone)',
    'CONTENT_ASSET_TRASHED',
    /foliwake asset restore voice\/gone.*file/,
  ],
  'a link in lesson text': [LESSON, 'CONTENT_URL_SCHEME', /a link cannot do that here.*in the text of the page/],
};
for (const [name, [body, code, says]] of Object.entries(REFUSED)) {
  test(`${name}: ${code}, once, and the page stays out of the preview`, T, async () => {
    if (code === 'CONTENT_ASSET_TRASHED') {
      await site.editor.trash(await site.editor.createFile('voice/gone', Buffer.from('ID3-gone'), MP3));
    }
    await site.write('refused', body);
    const result = await site.publisher.preview({ requestedBy: 'test' });
    const { diagnostics } = result.leftOut.find(({ page }) => page === 'refused');
    assert.deepEqual(
      diagnostics.map((each) => each.code),
      [code],
      JSON.stringify(diagnostics),
    );
    assert.match(`${diagnostics[0].message} ${diagnostics[0].fix}`, says);
    await site.write('refused', 'Nothing.');
  });
}

/** What the store says of the file → what the refusal says. */
const FAULTS = { missing: /no longer holds its file/, other: /holds other bytes in its place/ };
for (const [fault, says] of Object.entries(FAULTS)) {
  test(
    `a linked file that is ${fault} in the store: the preview is refused and names it, and no byte is read`,
    T,
    async () => {
      const { store, faults } = faultyStore(createMemoryStore());
      const own = await assetSite({ pages: { talk: '[Listen](asset:voice/talk)' }, store });
      try {
        await own.editor.createFile('voice/talk', RECORDING, MP3);
        faults.set(`media/${sha(RECORDING)}.mp3`, fault === 'missing' ? 'missing' : Buffer.from('short'));
        const refused = await own.publisher.preview({ requestedBy: 'test' });
        assert.equal(codeOf(refused), 'PUBLISH_BINDING_UNAVAILABLE', JSON.stringify(refused));
        assert.match(refused.message ?? refused.error.message, says);
        assert.match(refused.message ?? refused.error.message, /"asset:voice\/talk" \(version 1 of as_/);
      } finally {
        await own.close();
      }
    },
  );
}

test('a preview never reads a linked file, also not from a store that cannot tell its size', T, async () => {
  const key = `media/${sha(RECORDING)}.mp3`;
  const read = [];
  const memory = createMemoryStore();
  const watched = (hasHead) =>
    new Proxy(memory, {
      get(target, property) {
        if (property === 'head' && !hasHead) return undefined;
        const value = target[property];
        if (typeof value !== 'function') return value;
        return (...args) => {
          if (['get', 'getStream'].includes(property) && args[0] === key) read.push(property);
          return value.apply(target, args);
        };
      },
    });
  const own = await assetSite({ pages: { talk: '[Listen](asset:voice/talk)' }, store: watched(true) });
  try {
    await own.editor.createFile('voice/talk', RECORDING, MP3);
    await previewed(own);
    await own.reopen({ store: watched(false) });
    const refused = await own.publisher.preview({ requestedBy: 'test' });
    assert.equal(codeOf(refused), 'PUBLISH_BINDING_UNAVAILABLE', JSON.stringify(refused));
    assert.deepEqual(read, []);
  } finally {
    await own.close();
  }
});
