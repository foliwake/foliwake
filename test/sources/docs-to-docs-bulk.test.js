// `foliwake drive to-docs --tree` (src/sources/docs-migration/bulk*.ts): a small Drive tree with the source's
// rules (two lessons, a handbook chapter, an exam questions page, an English lesson, an old-layout file and a
// lesson the convention cannot carry). The dry run writes a Word file per page, mirroring the folders, and lists
// every status; --upload (fake Google) mirrors the folders under the new root, uploads one document per page,
// checks each again and writes a manifest a rerun resumes from; a request Google refuses is retried with pauses.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import sharp from 'sharp';

import { parsePack } from '../../dist/content/pack.js';
import { bulkToDocs } from '../../dist/sources/docs-migration/bulk.js';
import { bulkFailed, bulkSummaryLines } from '../../dist/sources/docs-migration/bulk-report.js';
import { retryingFetch } from '../../dist/sources/docs-migration/bulk-drive.js';
import { fakeGoogle } from './docs-bulk-fake-google.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = (name) => readFile(path.join(here, 'fixtures', 'docs-lessons', name), 'utf8');
const packText = await readFile(path.join(here, '..', 'plugins', 'google-docs', 'fixtures', 'lesson-blocks.json'), 'utf8');
const { pack } = parsePack(packText);

const TOPIC = '1. Полив [plant_basics]';
const TOOLS = `${TOPIC}/1. Садовый указатель [garden_tools]`;
const WATERING = `${TOPIC}/2. Сигналы листьев [plant_watering]`;
const BROKEN = `${TOPIC}/3. Сломанный урок [broken]`;
const ROOT_ID = '1NewRootFolderId000000000000000';

/** The rules of the Gadget `lessons` source, as `site show --json` lists them (notes left out). */
const RULES = [
  { match: '{*} [{topic}]/{*} [{subtopic}]/questions.md', path: '/lessons/ge/{topic}/{subtopic}/questions', metadata: { kind: 'questions', lang: 'ru' } },
  { match: '{topic_order}. {topic_title} [{topic}]/{order}. {*} [{subtopic}]/lesson/{lang:ru|en|ka}.md', path: '/lessons/ge/{topic}/{subtopic}/{lang}', metadata: { lang: '{lang}' } },
  { match: '{topic_order}. {topic_title} [{topic}]/{order}. {*} [{subtopic}]/handbook/{lang:ru|en|ka}.md', path: '/handbook/ge/{topic}/{subtopic}/{lang}', metadata: { kind: 'handbook', lang: '{lang}' } },
  { match: 'ru/{**}/{*}.md', ignore: true },
];

const HANDBOOK = '---\ntitle: Справочник\ndescription: Коротко о поливе.\n---\n# Справочник\n\n## Главное {#main}\n\nТекст с **важным** словом.\n\n- пункт один\n- пункт два\n';
const QUESTIONS = '---\ntitle: Проверка урока\n---\n# Проверка урока\n\nНомер — ID карточки в Rails.\n\n- 1729 — Какой лист?\n- 1737 — Какая грядка первая?\n';
const BROKEN_TEXT = '---\ntitle: Урок\n---\n# Урок\n\n```\ncode\n```\n';

let root;
let tree;
let codeRoot;

async function writeAt(relative, text) {
  const file = path.join(tree, ...relative.split('/'));
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, text);
}

/** The lesson's images/ beside its lesson/ folder: one distinct PNG per name the text uses. */
async function imagesFor(folder, text) {
  const names = [...new Set([...text.matchAll(/\.\.\/images\/([^)"\s]+)/g)].map((m) => m[1]))];
  await mkdir(path.join(tree, folder, 'images'), { recursive: true });
  for (const [i, image] of names.entries()) {
    const background = { r: (37 * i) % 256, g: 120, b: (91 * i) % 256 };
    await writeFile(path.join(tree, folder, 'images', image), await sharp({ create: { width: 4 + i, height: 3, channels: 3, background } }).png().toBuffer());
  }
}

before(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'foliwake-to-docs-bulk-'));
  tree = path.join(root, 'Georgia');
  codeRoot = path.join(root, 'code');
  for (const [name, definition] of Object.entries(JSON.parse(packText).blocks)) {
    await mkdir(path.join(codeRoot, 'components', name), { recursive: true });
    await writeFile(path.join(codeRoot, 'components', name, `${name}.json`), JSON.stringify(definition));
  }
  await writeFile(path.join(codeRoot, 'site.yaml'), 'version: 1\nauthoring: blocks-v3\n');
  const tools = await fixture('garden_tools.ru.md');
  const watering = await fixture('plant_watering.ru.md');
  await writeAt(`${TOOLS}/lesson/ru.md`, tools);
  await imagesFor(TOOLS, tools);
  await writeAt(`${TOOLS}/lesson/en.md`, '---\ntitle: Garden tools\n---\n# Garden tools\n');
  await writeAt(`${TOOLS}/handbook/ru.md`, HANDBOOK);
  await writeAt(`${TOOLS}/questions.md`, QUESTIONS);
  await writeAt(`${WATERING}/lesson/ru.md`, watering);
  await imagesFor(WATERING, watering);
  await writeAt(`${BROKEN}/lesson/ru.md`, BROKEN_TEXT);
  await writeAt('ru/old/lesson.md', '# old layout\n');
});
after(() => rm(root, { recursive: true, force: true }));

const run = (extra = {}) => bulkToDocs({ tree, codeRoot, lang: 'ru', kinds: null, rules: RULES, out: path.join(root, 'out'), upload: null, log: () => {}, ...extra });
const statusOf = (report) => Object.fromEntries(report.results.map((r) => [r.document, r.status]));
const noPause = { attempts: 4, firstDelayMs: 1, sleep: async () => {} };

describe('foliwake drive to-docs --tree', () => {
  test('dry run: a Word file per page, mirroring the folders; every status listed; the source tree unchanged', async () => {
    const out = path.join(root, 'dry');
    const report = await run({ out });
    assert.deepEqual(statusOf(report), {
      [`${TOOLS}/handbook/ru.md`]: 'done',
      [`${TOOLS}/lesson/ru.md`]: 'done',
      [`${TOOLS}/questions.md`]: 'done',
      [`${WATERING}/lesson/ru.md`]: 'done',
      [`${BROKEN}/lesson/ru.md`]: 'cannot-carry',
    });
    assert.match(report.results.find((r) => r.status === 'cannot-carry').detail, /a code outside blocks/);
    assert.deepEqual(report.left, [{ document: `${TOOLS}/lesson/en.md`, reason: 'language en, not ru', error: false }]);
    assert.equal(report.ignored, 1);
    assert.equal(bulkFailed(report), true);
    await access(path.join(out, ...TOOLS.split('/'), 'lesson', 'ru.docx'));
    await access(path.join(out, ...TOOLS.split('/'), 'questions.docx'));
    assert.match(await readFile(path.join(out, ...BROKEN.split('/'), 'lesson', 'ru.report.txt'), 'utf8'), /cannot move as it is/);
    const summary = bulkSummaryLines(report).join('\n');
    assert.match(summary, /lesson +2 +0 +0 +1 +0/);
    assert.match(summary, /all +4 +0 +0 +1 +0/);
    assert.match(summary, /language en, not ru: 1/);
    assert.match(summary, /Reasons \(times, pages\):\n  1 × 1  a code outside blocks cannot be written in Google Docs/);
    await access(path.join(tree, ...TOOLS.split('/'), 'lesson', 'ru.md'));
  });

  test('--include picks kinds; a file no rule fits fails the run', async () => {
    await writeAt('REPORT.md', '# notes\n');
    try {
      const report = await run({ kinds: ['handbook'], out: path.join(root, 'include') });
      assert.deepEqual(Object.values(statusOf(report)), ['done']);
      assert.ok(report.left.some((l) => l.error && l.document === 'REPORT.md'));
      assert.ok(report.left.some((l) => l.reason === 'kind questions, not in --include'));
      assert.equal(bulkFailed(report), true);
    } finally {
      await rm(path.join(tree, 'REPORT.md'));
    }
  });

  test('--path-prefix /v2: the pages of a second source under /v2; its source and rules written, the old source unchanged', async () => {
    const out = path.join(root, 'v2');
    const settings = { auth: 'service-account', folderId: '1OldFolder', subfolder: 'Georgia', identity: 'file-id' };
    const old = { id: 'lessons', displayName: 'Уроки', plugin: 'google-drive-markdown', owns: ['=/', '/lessons', '/handbook'], settings, credentials: { serviceAccountKey: 'FOLIWAKE_GDOCS_SA_KEY' }, mappings: RULES };
    const docsSource = { id: 'lessons-docs', prefix: '/v2', subfolder: 'Georgia' };
    const report = await run({ out, rules: old, kinds: ['lesson', 'questions'], docsSource });
    const pages = Object.fromEntries(report.results.map((r) => [r.document, r.page]));
    assert.equal(pages[`${TOOLS}/lesson/ru.md`], '/v2/lessons/ge/plant_basics/garden_tools/ru');
    assert.equal(pages[`${TOOLS}/questions.md`], '/v2/lessons/ge/plant_basics/garden_tools/questions');
    const source = JSON.parse(await readFile(path.join(out, 'lessons-docs.source.json'), 'utf8'));
    assert.deepEqual(source.owns, ['/v2']);
    assert.deepEqual(source.settings, { auth: 'service-account', folderId: '<ID of the new folder>', subfolder: 'Georgia', identity: 'file-id', docs: 'read' });
    assert.deepEqual(source.credentials, { serviceAccountKey: 'FOLIWAKE_GDOCS_SA_KEY' });
    assert.deepEqual(source.mappings.map((r) => r.path ?? null), ['/v2/lessons/ge/{topic}/{subtopic}/questions', '/v2/lessons/ge/{topic}/{subtopic}/{lang}', '/v2/handbook/ge/{topic}/{subtopic}/{lang}', null]);
    assert.deepEqual(source.mappings.map((r) => r.metadata ?? null), RULES.map((r) => r.metadata ?? null), 'the rule fields carry over as they are');
    assert.deepEqual(JSON.parse(await readFile(path.join(out, 'lessons-docs.mappings.json'), 'utf8')), source.mappings);
    assert.equal(old.mappings[1].path, '/lessons/ge/{topic}/{subtopic}/{lang}', 'the old rules are not changed');
    const summary = bulkSummaryLines(report).join('\n');
    assert.match(summary, /foliwake source add --site <site> --id lessons-docs --owns \/v2 /);
    assert.match(summary, /sources\.<index of lessons-docs>\.settings\.docs read/);
  });

  test('--upload: folders mirrored under the new root, one checked document per page, a manifest; a rerun skips what is done', async () => {
    const google = fakeGoogle({ tree, rootId: ROOT_ID, pack });
    const out = path.join(root, 'upload');
    const upload = { to: ROOT_ID, subfolder: 'Georgia', client: { clientId: 'client', clientSecret: null }, manifest: path.join(out, 'manifest.json') };
    const seams = { fetchImpl: google.fetchImpl, authorizeImpl: google.authorizeImpl, backoff: noPause };
    const report = await run({ out, upload, ...seams });
    assert.equal(report.results.filter((r) => r.status === 'done').length, 4, JSON.stringify(report.results));
    assert.equal(google.uploads(), 4, 'the lesson that cannot be carried is not uploaded');
    const documents = [...google.files.values()].filter((f) => f.mimeType.endsWith('document'));
    const placed = documents.map((d) => [...google.pathOf(d.parents[0]), d.name].join('/')).sort();
    assert.deepEqual(placed, [`${TOOLS}/handbook/ru`, `${TOOLS}/lesson/ru`, `${TOOLS}/questions`, `${WATERING}/lesson/ru`]);
    const georgia = [...google.files.values()].find((f) => f.name === 'Georgia');
    assert.deepEqual(georgia.parents, [ROOT_ID]);
    assert.ok(![...google.files.values()].some((f) => f.name === 'images'), 'pictures are inside the documents');

    const manifest = JSON.parse(await readFile(upload.manifest, 'utf8'));
    assert.equal(manifest.items[`${WATERING}/lesson/ru.md`].status, 'done');
    assert.equal(manifest.items[`${WATERING}/lesson/ru.md`].page, '/lessons/ge/plant_basics/plant_watering/ru');
    assert.equal(manifest.items[`${BROKEN}/lesson/ru.md`].status, 'cannot-carry');

    const [uploads, folders] = [google.uploads(), google.foldersCreated()];
    const again = await run({ out, upload, ...seams });
    assert.equal(again.results.filter((r) => r.status === 'skipped').length, 4);
    assert.equal(statusOf(again)[`${BROKEN}/lesson/ru.md`], 'cannot-carry');
    assert.equal(google.uploads(), uploads, 'nothing uploaded twice');
    assert.equal(google.foldersCreated(), folders, 'no folder created twice');
  });

  test('an upload Google answers 503 after creating the document: the rerun finds it and checks it, no second copy', async () => {
    const google = fakeGoogle({ tree, rootId: ROOT_ID, pack });
    google.failOnce((url) => url.includes('/upload/drive/v3/files'), 503, true);
    const out = path.join(root, 'resume');
    const upload = { to: ROOT_ID, subfolder: 'Georgia', client: { clientId: 'client', clientSecret: null }, manifest: path.join(out, 'manifest.json') };
    const seams = { fetchImpl: google.fetchImpl, authorizeImpl: google.authorizeImpl, backoff: noPause, kinds: ['handbook'] };
    const first = await run({ out, upload, ...seams });
    assert.equal(first.results[0].status, 'failed');
    assert.match(first.results[0].detail, /HTTP 503/);
    const second = await run({ out, upload, ...seams });
    assert.equal(second.results[0].status, 'done');
    assert.equal(google.uploads(), 1, 'the upload is not sent again');
    const documents = [...google.files.values()].filter((f) => f.mimeType.endsWith('document'));
    assert.equal(documents.length, 1);
    assert.equal(second.results[0].documentId, documents[0].id);
  });

  test('a manifest of another root is refused', async () => {
    const out = path.join(root, 'other-root');
    await mkdir(out, { recursive: true });
    const manifest = path.join(out, 'manifest.json');
    await writeFile(manifest, JSON.stringify({ version: 1, to: 'someOtherRoot', subfolder: 'Georgia', folders: {}, items: {} }));
    const google = fakeGoogle({ tree, rootId: ROOT_ID, pack });
    const upload = { to: ROOT_ID, subfolder: 'Georgia', client: { clientId: 'client', clientSecret: null }, manifest };
    await assert.rejects(run({ out, upload, fetchImpl: google.fetchImpl, authorizeImpl: google.authorizeImpl }), /records another upload/);
  });
});

describe('retryingFetch', () => {
  const answers = (statuses) => {
    const calls = [];
    const fetchImpl = async (url, init = {}) => {
      calls.push(init.method ?? 'GET');
      return new Response('{}', { status: statuses[calls.length - 1] ?? 200, headers: { 'retry-after': '0' } });
    };
    return { fetchImpl, calls };
  };

  test('429 and 5xx are retried with growing pauses', async () => {
    const pauses = [];
    const { fetchImpl, calls } = answers([429, 500, 503]);
    const response = await retryingFetch(fetchImpl, { attempts: 5, firstDelayMs: 100, sleep: async (ms) => pauses.push(ms) })('https://x.invalid/a');
    assert.equal(response.status, 200);
    assert.equal(calls.length, 4);
    assert.deepEqual(pauses, [100, 200, 400]);
  });

  test('an upload (POST) is retried on 429 only; the last answer is returned after the attempts', async () => {
    const post = answers([500]);
    assert.equal((await retryingFetch(post.fetchImpl, noPause)('https://x.invalid/u', { method: 'POST' })).status, 500);
    assert.equal(post.calls.length, 1);
    const slow = answers([429, 429, 429, 429, 429]);
    assert.equal((await retryingFetch(slow.fetchImpl, noPause)('https://x.invalid/u', { method: 'POST' })).status, 429);
    assert.equal(slow.calls.length, noPause.attempts);
  });
});
