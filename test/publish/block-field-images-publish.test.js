// A picture inside the text of a block field, end to end: a Google Docs block form whose caption field holds an
// inserted picture (alt text `tag:2.1`, as a site's tag mark) is converted by the google-docs plugin, compiled
// against the live code's block definitions and published. The picture's media variants are stored like a body
// image's, and the live HTML has the <img alt="tag:2.1"> inside the field.
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, test } from 'node:test';

import sharp from 'sharp';

import { parsePack } from '../../dist/content/pack.js';
import { sourceBlocksOf } from '../../dist/sources/source-blocks.js';
import { convertDocument } from '../../plugins/google-docs/dist/blocks/convert-document.js';
import { DocBuilder, paragraph } from '../plugins/google-drive-markdown/docs-helpers.js';
import { cleanupAll, commitCode, editFile, live, setup, writeContent } from './helpers.js';

after(cleanupAll);

const CARD = {
  label: { ru: 'Карточка' },
  fields: [{ name: 'caption', type: 'text', label: { ru: 'Подпись' } }],
};
const MEDIA = './card-media/tag.png';

/** Defines the `card` block in the workspace code (definition and descriptor) and commits it. */
async function defineCard(ws) {
  await mkdir(path.join(ws, 'components', 'card'), { recursive: true });
  await writeFile(path.join(ws, 'components', 'card', 'card.json'), JSON.stringify(CARD, null, 2));
  await writeFile(path.join(ws, 'components', 'card', 'card.css'), '[data-component="card"] { padding: 1rem; }\n');
  await editFile(ws, 'components/components.json', (text) => {
    const descriptor = JSON.parse(text);
    descriptor.components.card = { css: true, js: false };
    return `${JSON.stringify(descriptor, null, 2)}\n`;
  });
  commitCode(ws, 'card block');
}

/** The lesson as the google-docs plugin writes it: a block form, its caption field with an inline picture. */
function cardMarkdown() {
  const doc = new DocBuilder().title('Ярлыки');
  const tag = doc.image('https://lh7-rt.googleusercontent.com/docsz/tag-2-1?key=fixture', 'tag:2.1');
  const caption = [paragraph(['Подпись']), paragraph(['Ярлык ', tag, ' — главная метка.'])];
  doc.table([
    [[paragraph(['Карточка'])], []],
    [caption, []],
  ]);
  const table = doc.content[doc.content.length - 1].table;
  table.columns = 2;
  for (const row of table.tableRows) row.tableCells[0].tableCellStyle = { columnSpan: 2 };
  const tab = doc.json().tabs[0].documentTab;
  const blocks = sourceBlocksOf(
    parsePack(JSON.stringify({ schema: 'foliwake-blocks/1', blocks: { card: CARD } })).pack,
  );
  const images = new Map([['kix.img1', { name: MEDIA }]]);
  const converted = convertDocument({
    documentId: 'doc1',
    tabId: 't.0',
    tab,
    images,
    blocks,
    fallbackTitle: 'card',
    authoringDefault: 'blocks-v3',
  });
  assert.deepEqual(converted.errors, []);
  return converted.markdown.replace(/^---\n/, '---\nid: card-page\npath: /card\nlang: ru\nauthoring: blocks-v2\n');
}

test('a Docs block form with a picture inside its caption text builds and publishes; its media is stored', async () => {
  const { ws, store, publisher } = await setup();
  try {
    await defineCard(ws);
    const prepared = await publisher.prepareCode({ requestedBy: 'test' });
    assert.equal(prepared.state, 'done', JSON.stringify(prepared));
    const promoted = await publisher.promoteCode({ codeRelease: prepared.codeRelease, requestedBy: 'test' });
    assert.equal(promoted.state, 'committed', JSON.stringify(promoted));

    const markdown = cardMarkdown();
    assert.match(
      markdown,
      /\n:::card\n\nЯрлык !\[tag\\:2\\\.1\]\(\.\/card-media\/tag\.png\) — главная метка\\\.\n\n:::\n/,
    );
    await writeContent(ws, 'card.md', markdown);
    await mkdir(path.join(ws, 'content', 'card-media'), { recursive: true });
    const png = await sharp({ create: { width: 64, height: 64, channels: 3, background: { r: 200, g: 40, b: 40 } } })
      .png()
      .toBuffer();
    await writeFile(path.join(ws, 'content', 'card-media', 'tag.png'), png);

    const published = await publisher.publish({ pages: ['card-page'], requestedBy: 'test' });
    assert.equal(published.state, 'committed', JSON.stringify(published));
    const entry = (await live(store)).cr.entries['/card'];
    const body = (await store.get(`blobs/sha256/${entry.body.slice('sha256:'.length)}`)).body.toString('utf8');
    const img = '<img src="/media/[^"]+" srcset="[^"]+" sizes="[^"]+" width="64" height="64" alt="tag:2\\.1"[^>]*>';
    assert.match(body, new RegExp(`<p data-field="caption">Ярлык ${img} — главная метка\\.</p>`));
    assert.ok(entry.media.length > 0, 'the picture has stored variants');
    for (const key of entry.media) assert.equal((await store.get(key)).status, 'ok', `${key} is stored`);
    assert.ok(
      entry.media.some((key) => body.includes(`/${key}`)),
      'the <img> names a stored variant',
    );
  } finally {
    publisher.close();
  }
});
