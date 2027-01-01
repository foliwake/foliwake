// `languages` in site.yaml: the folders or endings and their tags are read and checked, by the site code reader, the
// publisher and a delivery.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, test } from 'node:test';

import { LANGUAGE_FOLDERS_LIMIT } from '@foliwake/release-formats/language-settings';
import { readAudienceTag, speaksFor } from '@foliwake/release-formats/language-tags';
import { DEFAULT_SITE_CONFIG, SITE_FILE, parseSiteConfig } from '@foliwake/release-formats/site-config';
import { readSiteCode } from '../../dist/content/site-code.js';
import { readCodeSiteConfig } from '../../dist/publish/code.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { siteSettingsOf } from '../../packages/origin/dist/live-delivery.js';
import { cleanupAll, commitCode, git, live, makeWorkspace, open, readJson } from './helpers.js';
import { codeFileKey, codeReleaseKey } from '../../dist/publish/records.js';
import { storeCode } from './sitemap-site.js';

after(cleanupAll);

const parse = (text) => parseSiteConfig(Buffer.from(`version: 1\n${text}`));
const THREE = 'languages:\n  default: en\n  folders: { /: en, /de: de, /uk: EN-gb }\n';
const tagsOf = ({ folders }) => folders.map(({ folder, audience }) => [folder, audience.tag]);

test('folders and their tags are read in the order of the file, each tag in its one spelling', () => {
  const { languages } = parse(THREE).config;
  assert.deepEqual(tagsOf(languages), [
    ['/', 'en'],
    ['/de', 'de'],
    ['/uk', 'en-GB'],
  ]);
  assert.equal(languages.default, 'en');
  const scripts = parse('languages:\n  folders: { /zh: ZH-hant, /sr/latn: sr-latn-rs }\n').config.languages;
  assert.deepEqual(tagsOf(scripts), [
    ['/zh', 'zh-Hant'],
    ['/sr/latn', 'sr-Latn-RS'],
  ]);
  assert.equal(scripts.default, null);
  assert.equal(scripts.at, 'start');
  const endings = parse('languages:\n  default: ru\n  endings: { /ru: ru, /en: en }\n').config.languages;
  assert.deepEqual(
    [endings.at, endings.default, tagsOf(endings)],
    [
      'end',
      'ru',
      [
        ['/ru', 'ru'],
        ['/en', 'en'],
      ],
    ],
  );
  assert.deepEqual(parse('').config, DEFAULT_SITE_CONFIG);
  assert.equal(Object.hasOwn(parse('').config, 'languages'), false);
});

test('anything else is refused with its position and what to write', () => {
  const folders = (text) => `languages:\n  folders: ${text}`;
  for (const [text, expected] of [
    ['languages: true', /line 2, column 12: languages must be a mapping with `folders` or `endings`/],
    [
      'languages: { default: en }',
      /line 2, column 12: languages names no `folders` and no `endings`: a mapping such as/,
    ],
    ['languages: { folders: [/de] }', /languages\.folders must be a mapping of paths to tags/],
    ['languages: { endings: /ru }', /languages\.endings must be a mapping of paths to tags/],
    [
      'languages: { folders: { /: en, /de: de }, endings: { /en: en, /ru: ru } }',
      /has `folders` and `endings`; a site has its languages in one of the two places/,
    ],
    ['languages: { endings: { /en: en, ru: ru } }', /languages\.endings: "ru" is no path: the path comes first/],
    [
      'languages: { folder: 1, folders: { /: en, /de: de } }',
      /languages: unknown key "folder"; allowed: default, folders, endings/,
    ],
    [folders('{ /: en }'), /languages\.folders must name 2 to 100 paths, and names 1/],
    [folders('{ /: en, de: de }'), /"de" is no path: the path comes first and its tag second, as in `\/de: de`/],
    [folders('{ /: en, /DE: de }'), /"\/DE" is not a path of the site/],
    [folders('{ /: en, /de/: de }'), /"\/de\/" is not a path of the site/],
    [folders('{ /: en, 5: de }'), /5 must be a path such as \/ or \/de/],
    [folders('{ /: en, /en: EN }'), /\/ and \/en are both for en; a tag is named once/],
    [folders('{ /: en, /de: german }'), /the tag of \/de must be a language with an optional script and country/],
    [folders('{ /: en, /de: }'), /the tag of \/de must be a language/],
    [folders('{ /: en, /xx: xx }'), /the tag of \/xx names no language: xx is not an ISO 639-1 code/],
    [folders('{ /: en, /es: es-419 }'), /the tag of \/es must be a language/],
    [folders('{ /: en, /sr: sr-Xxxx }'), /names no script: Xxxx is not an ISO 15924 code/],
    [folders('{ /: en, /uk: en-UK }'), /names no country: UK is not an ISO 3166-1 code/],
    [`${THREE.replace('default: en', 'default: fr')}`, /languages\.default fr is none of the tags that the lines name/],
    [`${THREE.replace('default: en', 'default: english')}`, /languages\.default "english" must be a language/],
    [`${THREE.replace('default: en', 'default: [en]')}`, /languages\.default null must be a language/],
  ]) {
    const { config, problems } = parse(`${text}\n`);
    assert.equal(config, undefined, text);
    assert.equal(problems.length, 1, `${text}: ${problems.join(' | ')}`);
    assert.match(problems[0], expected, text);
  }
});

test('a folder named twice is refused, and so are more folders than a group may have pages', () => {
  const twice = parse('languages:\n  folders:\n    /de: de\n    /fr: fr\n    /de: en\n');
  assert.equal(twice.config, undefined);
  assert.deepEqual(twice.problems, ['line 6, column 5: Duplicate key "/de".']);
  const many = (count) => Array.from({ length: count }, (_, n) => `    /f${n}: en\n`).join('');
  const { problems } = parse(`languages:\n  folders:\n${many(LANGUAGE_FOLDERS_LIMIT + 1)}`);
  assert.match(problems[0], /must name 2 to 100 paths, and names 101/);
});

test('a tag is a language with an optional script and country from the lists; a page speaks for it by language', () => {
  for (const [value, tag] of Object.entries({ de: 'de', 'PT-br': 'pt-BR', 'zh-hans-cn': 'zh-Hans-CN', KA: 'ka' })) {
    assert.equal(readAudienceTag(value).audience.tag, tag);
  }
  const none = ['', 'eng', 'e', 'en_GB', 'en-GB-oxendict', 'en-Latn-GB-x', 'x-default', 'mo', 'en-ZZ', 5, null];
  for (const value of none) {
    assert.equal(readAudienceTag(value).audience, undefined, String(value));
  }
  const { audience: british } = readAudienceTag('en-GB');
  for (const lang of ['en', 'EN', 'en-GB', 'en-US', 'en-Latn']) assert.ok(speaksFor(lang, british), lang);
  for (const lang of ['de', 'e', 'eng', '']) assert.ok(!speaksFor(lang, british), lang);
  const { audience: traditional } = readAudienceTag('zh-Hant');
  for (const lang of ['zh-Hant', 'zh-hant-TW']) assert.ok(speaksFor(lang, traditional), lang);
  for (const lang of ['zh', 'zh-TW', 'zh-Hans']) assert.ok(!speaksFor(lang, traditional), lang);
});

async function siteWorkspace(text) {
  const ws = await makeWorkspace();
  await writeFile(path.join(ws, SITE_FILE), text);
  git(ws, 'add', SITE_FILE);
  commitCode(ws, 'site settings');
  return ws;
}

test('code with the lines is read and prepared, as the first release of a site too', async (t) => {
  const ws = await siteWorkspace(`version: 1\n${THREE}`);
  assert.deepEqual((await readSiteCode(ws)).issues, []);
  const store = createMemoryStore();
  const publisher = await open(ws, store, { liveUrl: 'https://www.example.com' });
  t.after(() => publisher.close());
  assert.equal((await publisher.init({ requestedBy: 'test' })).state, 'committed');
  const prepared = await publisher.prepareCode({ requestedBy: 'test' });
  assert.deepEqual([prepared.state, prepared.warnings], ['done', undefined]);
});

for (const prepared of [false, true]) {
  const kind = prepared ? 'prepared' : 'legacy';
  test(`the publisher and delivery read languages from a ${kind} release`, async (t) => {
    const ws = await makeWorkspace();
    const store = createMemoryStore();
    const publisher = await open(ws, store);
    t.after(() => publisher.close());
    await publisher.init({ requestedBy: 'test' });
    const base = (await live(store)).sr.code_release;
    const id = await storeCode(store, base, { [SITE_FILE]: `version: 1\n${THREE}` }, { prepared });
    const from = store.log.length;
    assert.deepEqual(tagsOf((await readCodeSiteConfig(store, id)).languages).length, 3);
    const state = { siteConfigs: new Map(), reader: { readObjectRaw: (key) => store.get(key) } };
    const settings = await siteSettingsOf(state, id, await readJson(store, codeReleaseKey(id)));
    assert.equal(settings.languages.default, 'en');
    const reads = store.log.slice(from).filter(([, key]) => key === codeFileKey(id, SITE_FILE));
    assert.equal(reads.length, prepared ? 0 : 2);
  });
}
