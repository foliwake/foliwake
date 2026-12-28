// A link to a data file of a kind the site does not take (src/content/data-not-allowed.ts): the problem names the
// file, its kind and the setting to write. In running text it is a warning, because the page itself is fine; in a
// block field, which takes no ordinary link, it is the error of the block.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';

import { buildSite } from '../../dist/content/index.js';
import { pageCacheIn } from '../../dist/content/page-cache.js';
import { dataCacheContext, dataSettingsOfExtensions } from '../../dist/files/kinds.js';
import { renderMaterialized } from '../../dist/sources/engine-render.js';
import { resolveDataSettings } from '../../dist/sites/file-settings.js';
import { PACK, buildPage, errors, pageText, siteWith, warnings } from './data-helpers.js';

const T = { timeout: 60_000 };
const CODE = 'CONTENT_DATA_NOT_ALLOWED';
const GAMES = '[Games](./data/games.fwix)';
const NOT_PUBLISHED = 'so the file is not published and the link leads nowhere.';
const settingsOf = (site) => resolveDataSettings(site);

const bodyPage = (link, data) => buildPage({ 'p.md': pageText(link) }, { data });
const blockPage = (content, data) =>
  buildPage({ 'p.md': pageText(`:::story-map\n\n${content}\n\n:::`, { authoring: 'blocks-v3' }) }, { data });

test('a site with files that does not name the kind: the file, the kind and both ways to turn it on', T, async () => {
  const page = await bodyPage(GAMES, settingsOf({ files: {} }));
  assert.deepEqual(errors(page), []);
  const [problem, ...more] = warnings(page);
  assert.deepEqual(more, []);
  assert.deepEqual([problem.code, problem.line, problem.column], [CODE, 9, 1]);
  const named = 'The page links "./data/games.fwix", a file of the kind "indexed".';
  assert.equal(problem.message, `${named} The settings of this site do not allow this kind, ${NOT_PUBLISHED}`);
  const inFile = 'In foliwake.config.json, write "allow": ["indexed"] inside "files" in the entry of this site.';
  const onServer = `For a site on a server, run \`foliwake site set files.allow '["indexed"]'\`.`;
  assert.ok(problem.fix.startsWith(`${inFile} ${onServer}`), problem.fix);
  assert.match(page.body, /<a href="\.\/data\/games\.fwix">Games<\/a>/, 'the page is rendered as before');
});

test('a site without files: a kind that needs the setting only, and one that must be named', T, async () => {
  const [song] = warnings(await bodyPage('[Song](./song.mp3)', null));
  const named = 'The page links "./song.mp3", a file of the kind "audio".';
  assert.equal(song.message, `${named} This site has no "files" setting, ${NOT_PUBLISHED}`);
  assert.match(song.fix, /write "files": \{\} in the entry of this site\..*`foliwake site set files '\{\}'`/);
  const [games] = warnings(await bodyPage(GAMES, null));
  assert.match(games.fix, /write "files": \{"allow": \["indexed"\]\} in/);
});

test('the kinds the site allows already stay in the advice', T, async () => {
  const [kept] = warnings(await bodyPage(GAMES, settingsOf({ files: { allow: ['text'] } })));
  assert.match(kept.fix, /write "allow": \["text", "indexed"\] inside "files"/);
  assert.match(kept.fix, /`foliwake site set files\.allow '\["text", "indexed"\]'`/);
});

test('the advice is right for both names of the setting, and the same where the name is not known', T, async () => {
  const fixOf = async (data) => warnings(await bodyPage(GAMES, data))[0].fix;
  const named = await fixOf(settingsOf({ files: { allow: ['text'] } }));
  const old = await fixOf(settingsOf({ data: { allow: ['.csv', '.json', '.txt'] } }));
  const inSync = await fixOf(dataSettingsOfExtensions(['.geojson', '.mp3', '.csv', '.json', '.txt']));
  assert.deepEqual([old, inSync], [named, named]);
  const rename = 'rename it to "files" and change its "allow" to this list in one step';
  const last = `If the site still has the older setting "data", ${rename} (on a server: \`foliwake site edit\`).`;
  assert.ok(named.endsWith(last), named);
});

test(
  'a block field: the same words as the error of the block, also inside bold text and for [text][id]',
  T,
  async () => {
    const contents = [
      `- ${GAMES}`,
      `- **${GAMES}**`,
      '- [Games][g]\n\n:::\n\n[g]: ./data/games.fwix\n\n:::story-map\n\n## B',
    ];
    const [inBody] = warnings(await bodyPage(GAMES, settingsOf({ files: {} })));
    for (const content of contents) {
      const page = await blockPage(`## Map\n\n${content}`, settingsOf({ files: {} }));
      const [problem, ...more] = errors(page);
      assert.deepEqual(more, [], content);
      assert.equal(problem.code, 'BLOCKS_INLINE_UNSUPPORTED', content);
      assert.deepEqual([problem.message, problem.fix], [inBody.message, inBody.fix], content);
      assert.deepEqual(warnings(page), [], 'one link, one problem');
    }
  },
);

test('a sync and a preview compile softly: the box in place of the block says what to write', T, async () => {
  const text = pageText(`:::story-map\n\n## Map\n\n- ${GAMES}\n\n:::`, { authoring: 'blocks-v3' });
  const dir = await siteWith({ 'p.md': text });
  try {
    const built = await buildSite({ cwd: dir, siteBlocks: { pack: PACK, soft: true }, data: null });
    const [page] = built.pages;
    assert.deepEqual(errors(page), []);
    assert.equal(warnings(page)[0].code, 'BLOCKS_INLINE_UNSUPPORTED');
    assert.match(page.body, /data-foliwake-problem="BLOCKS_INLINE_UNSUPPORTED".*In foliwake\.config\.json, write/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a heading field takes no data link whatever the settings say; an ordinary link keeps its words', T, async () => {
  const [heading] = errors(await blockPage(`## ${GAMES}`, null));
  assert.equal(heading.message, 'A data link is not allowed in heading fields; put it in a text or list field.');
  const [ordinary] = errors(await blockPage('## Map\n\n- [Other](./other.md)', null));
  assert.match(ordinary.message, /^"link" is not supported in block fields yet/);
});

test(
  'a relative link to a video on a site that does not name the kind: the HTML it had, and a warning',
  T,
  async () => {
    for (const data of [null, settingsOf({ files: {} })]) {
      const page = await bodyPage(
        '[Turn](./clips/turn.mp4) [Far](https://example.org/a.mp4) [Root](/clips/b.mp4)',
        data,
      );
      assert.deepEqual(errors(page), []);
      assert.equal(warnings(page).filter(({ code }) => code === CODE).length, 1, 'the one beside the page');
      assert.match(page.body, /<a href="\.\/clips\/turn\.mp4">Turn<\/a>/);
      assert.match(page.body, /<a href="\/clips\/b\.mp4">Root<\/a>/);
      assert.equal(page.data, undefined);
    }
  },
);

test('links that name no data file next to the page say nothing', T, async () => {
  const links = '[a](https://example.org/a.fwix) [b](/data/b.csv) [c](./c.md) [d](./d.pdf) [e](#x.csv)';
  const codes = (await bodyPage(links, null)).diagnostics.map(({ code }) => code);
  assert.ok(!codes.includes(CODE), codes.join());
});

test('a sync says it too, with and without the files setting', T, async () => {
  const dir = await siteWith({ 'p.md': pageText(GAMES) });
  try {
    const filesDir = path.join(dir, 'content');
    for (const data of [{}, { dataExtensions: ['.geojson', '.mp3'] }]) {
      const render = { filesDir, tmp: dir, siteBlocks: { pack: PACK }, authoringDefault: null, mapper: null, ...data };
      const built = await renderMaterialized(render);
      assert.deepEqual(
        built.pages[0].diagnostics.map(({ code }) => code),
        [CODE],
      );
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('such a page stays in the page cache, and allowing the kind compiles it again', T, async () => {
  const dir = await siteWith({ 'p.md': pageText('[Prices](./prices.csv)'), 'prices.csv': 'a,b\n' });
  const cached = async () => {
    const names = await readdir(path.join(dir, 'cache', 'pages'), { recursive: true });
    return names.filter((name) => name.endsWith('.json')).length;
  };
  const codesWith = async (data) => {
    const pageCache = pageCacheIn(dir, 'test', dataCacheContext(data), { digestOf: () => 'same' });
    const built = await buildSite({ cwd: dir, data, pageCache });
    return built.pages[0].diagnostics.map(({ code }) => code);
  };
  try {
    assert.deepEqual(await codesWith(null), [CODE]);
    assert.equal(await cached(), 1);
    assert.deepEqual(await codesWith(null), [CODE]);
    assert.deepEqual(await codesWith(settingsOf({ files: { allow: ['text'] } })), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
