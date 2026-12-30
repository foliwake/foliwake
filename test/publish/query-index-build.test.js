// Query index building: every path that
// creates a site release builds (or, for a full rollback, copies and
// verifies) its indexes before the record is uploaded; ambiguous-CAS recovery
// reuses the prepared release.
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, test } from 'node:test';

import {
  INDEX_LIMITS,
  buildIndexObject,
  buildIndexes,
  indexKey,
  parseIndexObject,
} from '../../dist/publish/indexes.js';
import { parseQueryConfig } from '@foliwake/release-formats/query';
import { operationResult } from '../../dist/core/operation-result.js';
import { scrubberFor } from '../../dist/core/scrub.js';
import { digestBytes } from '../../dist/shared/canonical.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import {
  cleanupAll,
  commitCode,
  git,
  helpPage,
  live,
  makeWorkspace,
  open,
  readJson,
  recordingCas,
  writeContent,
} from './helpers.js';

after(cleanupAll);

const QUERY = `version: 1
indices:
  default:
    include: ["/**"]
    exclude: ["/fragments/**"]
    target: /query-index.json
    properties: [title, description, lang]
  lessons:
    include: ["/lessons/**"]
    target: /lessons/query-index.json
    properties: [id, title]
`;

const lessonPage = (id, title, { lang, description, pagePath } = {}) => `---
id: ${id}
path: ${pagePath ?? `/lessons/${id}`}
title: ${title}
${description ? `description: ${description}\n` : ''}${lang ? `lang: ${lang}\n` : ''}---

# ${title}

Text of ${id}.
`;

async function queryWorkspace(query = QUERY) {
  const ws = await makeWorkspace();
  await writeFile(path.join(ws, 'query.yaml'), query);
  git(ws, 'add', 'query.yaml');
  commitCode(ws, 'query config');
  return ws;
}

async function readIndex(store, entry, prefix = '') {
  const object = await store.get(indexKey(entry.digest, prefix));
  assert.equal(object.status, 'ok', `index object ${entry.digest} exists`);
  assert.equal(digestBytes(object.body), entry.digest);
  return parseIndexObject(object.body);
}

async function setupQuery(options = {}) {
  const ws = await queryWorkspace(options.query);
  const store = options.store ?? createMemoryStore();
  const publisher = await open(ws, store, options);
  const init = await publisher.init({});
  assert.ok(['committed', 'done'].includes(init.state), JSON.stringify(init));
  return { ws, store, publisher, init };
}

test('pure build: deterministic bytes, path order in code units, "" for missing values, lang fallback', () => {
  const { config } = parseQueryConfig(Buffer.from(QUERY));
  const entry = (pageId, metadata) => ({
    page_id: pageId,
    body: `sha256:${'0'.repeat(64)}`,
    metadata: { title: null, description: null, components: [], ...metadata },
    media: [],
    source_digest: `sha256:${'1'.repeat(64)}`,
  });
  const entries = {
    '/lessons/b': entry('b', { title: 'B', lang: 'ru' }),
    '/lessons/a-z': entry('az', { title: 'AZ' }),
    '/lessons/a': entry('a', { title: 'A', description: 'about a' }),
    '/fragments/nav': entry('nav', { title: 'Nav' }),
    '/': entry('home', { title: 'Home' }),
  };
  const one = buildIndexes(entries, { config, shellLang: 'en' });
  const reordered = Object.fromEntries(Object.entries(entries).reverse());
  const two = buildIndexes(reordered, { config, shellLang: 'en' });
  assert.deepEqual(one.manifest, two.manifest);
  assert.deepEqual(
    one.indexes.map((i) => i.bytes),
    two.indexes.map((i) => i.bytes),
  );
  const def = parseIndexObject(one.indexes[0].bytes);
  assert.deepEqual(def.columns, ['path', 'title', 'description', 'lang']);
  assert.deepEqual(def.rows, [
    ['/', 'Home', '', 'en'],
    ['/lessons/a', 'A', 'about a', 'en'],
    ['/lessons/a-z', 'AZ', '', 'en'],
    ['/lessons/b', 'B', '', 'ru'],
  ]);
  assert.deepEqual(one.manifest['/query-index.json'].rows, 4);
  const lessons = parseIndexObject(one.indexes[1].bytes);
  assert.deepEqual(
    lessons.rows.map((r) => r[1]),
    ['a', 'az', 'b'],
  );
  // Only declared properties: never bodies, digests or source paths.
  assert.doesNotMatch(one.indexes[0].bytes.toString('utf8'), /sha256:|source_digest|body/);
  // A different shell lang is a different index.
  assert.notEqual(
    buildIndexes(entries, { config, shellLang: 'de' }).manifest['/query-index.json'].digest,
    one.manifest['/query-index.json'].digest,
  );
  assert.equal(buildIndexes(entries, { config: null, shellLang: 'en' }), null);
});

test('page field properties: text as is, a list as JSON text, "" when the page has none', () => {
  const query =
    'version: 1\nindices:\n  lessons:\n    include: ["/**"]\n    target: /lessons.json\n    properties: [title, country, subtopics, constructor]\n';
  const { config } = parseQueryConfig(Buffer.from(query));
  const entry = (pageId, metadata) => ({
    page_id: pageId,
    body: `sha256:${'0'.repeat(64)}`,
    metadata: { title: pageId, description: null, components: [], ...metadata },
    media: [],
    source_digest: `sha256:${'1'.repeat(64)}`,
  });
  const entries = {
    '/a': entry('a', { fields: { country: 'ge', subtopics: ['plant_watering', 'x "y"'] } }),
    '/b': entry('b', { fields: { subtopics: [] } }),
    '/c': entry('c', {}),
  };
  const index = parseIndexObject(buildIndexObject(config.indices[0], entries, 'en').bytes);
  assert.deepEqual(index.columns, ['path', 'title', 'country', 'subtopics', 'constructor']);
  assert.deepEqual(index.rows, [
    ['/a', 'a', 'ge', '["plant_watering","x \\"y\\""]', ''],
    ['/b', 'b', '', '[]', ''],
    ['/c', 'c', '', '', ''],
  ]);
});

test('limits refuse with a diagnostic naming the index; nothing is truncated', () => {
  const { config } = parseQueryConfig(Buffer.from(QUERY));
  const entry = (i, metadata = {}) => ({
    page_id: `p${i}`,
    body: `sha256:${'0'.repeat(64)}`,
    metadata: { title: `T${i}`, description: null, components: [], ...metadata },
    media: [],
    source_digest: `sha256:${'1'.repeat(64)}`,
  });
  const long = { '/lessons/x': entry(1, { title: 'é'.repeat(INDEX_LIMITS.valueChars + 1) }) };
  assert.throws(
    () => buildIndexes(long, { config, shellLang: 'en' }),
    (error) =>
      error.code === 'PUBLISH_INDEX_LIMIT' &&
      /"default" \(\/query-index\.json\).*title value of 1001 characters on page "p1" \(\/lessons\/x\)/.test(
        error.message,
      ),
  );
  const exact = { '/lessons/x': entry(1, { title: 'é'.repeat(INDEX_LIMITS.valueChars) }) };
  assert.ok(buildIndexes(exact, { config, shellLang: 'en' }));
  const many = {};
  for (let i = 0; i <= INDEX_LIMITS.rows; i++) many[`/p${i}`] = entry(i);
  assert.throws(
    () => buildIndexObject(config.indices[0], many, 'en'),
    (error) => error.code === 'PUBLISH_INDEX_LIMIT' && /50001 rows; at most 50000/.test(error.message),
  );
});

test('byte budgets: 10 MB per index object and 50 MB per release refuse at the boundary', () => {
  const entry = (i) => ({
    page_id: `p${i}`,
    body: `sha256:${'0'.repeat(64)}`,
    metadata: { title: 't'.repeat(1000), description: 'd'.repeat(1000), components: [] },
    media: [],
    source_digest: `sha256:${'1'.repeat(64)}`,
  });
  const entries = {};
  for (let i = 0; i < 5150; i++) entries[`/p${i}`] = entry(i); // ~10.4 MB per index with title + description
  const one = (n) => `  i${n}:\n    include: ["/**"]\n    target: /i${n}.json\n    properties: [title, description]`;
  const config = (n) =>
    parseQueryConfig(Buffer.from(`version: 1\nindices:\n${Array.from({ length: n }, (_, i) => one(i)).join('\n')}\n`))
      .config;
  const single = buildIndexes(entries, { config: config(1), shellLang: 'en' });
  assert.ok(
    single.indexes[0].bytes.length < INDEX_LIMITS.objectBytes &&
      single.indexes[0].bytes.length > 0.95 * INDEX_LIMITS.objectBytes,
    `${single.indexes[0].bytes.length}`,
  );
  for (let i = 5150; i < 5250; i++) entries[`/p${i}`] = entry(i);
  assert.throws(
    () => buildIndexes(entries, { config: config(1), shellLang: 'en' }),
    (error) =>
      error.code === 'PUBLISH_INDEX_LIMIT' &&
      /"i0" \(\/i0\.json\) is \d+ bytes; at most 10485760 are allowed per index/.test(error.message),
  );
  for (let i = 5150; i < 5250; i++) delete entries[`/p${i}`];
  assert.equal(
    buildIndexes(entries, { config: config(5), shellLang: 'en' }).indexes.length,
    5,
    'five ~10.4 MB indexes fit in 50 MB',
  );
  assert.throws(
    () => buildIndexes(entries, { config: config(6), shellLang: 'en' }),
    (error) =>
      error.code === 'PUBLISH_INDEX_LIMIT' && /"i5".*at most 52428800 are allowed per site release/.test(error.message),
  );
});

test('init builds empty indexes; publish, unpublish and a path-only rename rebuild them', async () => {
  const { ws, store, publisher } = await setupQuery();
  let { sr } = await live(store);
  assert.deepEqual(Object.keys(sr.indexes).sort(), ['/lessons/query-index.json', '/query-index.json']);
  assert.equal(sr.indexes['/query-index.json'].rows, 0);
  assert.deepEqual(sr.indexes['/lessons/query-index.json'].columns, ['path', 'id', 'title']);
  assert.deepEqual((await readIndex(store, sr.indexes['/query-index.json'])).rows, []);

  await writeContent(ws, 'mulch.md', lessonPage('mulch', 'Мульча', { lang: 'ru', description: 'Слои' }));
  await writeContent(ws, 'tools.md', lessonPage('tools', 'Tools'));
  let result = await publisher.publish({ pages: ['mulch', 'tools', 'help'] });
  assert.equal(result.state, 'committed', JSON.stringify(result));
  ({ sr } = await live(store));
  assert.deepEqual((await readIndex(store, sr.indexes['/query-index.json'])).rows, [
    ['/help', 'Help', '', 'en'],
    ['/lessons/mulch', 'Мульча', 'Слои', 'ru'],
    ['/lessons/tools', 'Tools', '', 'en'],
  ]);
  const lessonsDigest = sr.indexes['/lessons/query-index.json'].digest;

  // Another page outside /lessons: the lessons index is byte-identical (same digest).
  result = await publisher.publish({ pages: ['questions'] });
  ({ sr } = await live(store));
  assert.equal(sr.indexes['/lessons/query-index.json'].digest, lessonsDigest);
  assert.equal(sr.indexes['/query-index.json'].rows, 4);

  // Path-only rename.
  await writeContent(ws, 'tools.md', lessonPage('tools', 'Tools', { pagePath: '/lessons/shed-tools' }));
  result = await publisher.publish({ pages: ['tools'] });
  assert.equal(result.state, 'committed', JSON.stringify(result));
  ({ sr } = await live(store));
  assert.deepEqual((await readIndex(store, sr.indexes['/lessons/query-index.json'])).rows, [
    ['/lessons/mulch', 'mulch', 'Мульча'],
    ['/lessons/shed-tools', 'tools', 'Tools'],
  ]);

  result = await publisher.unpublish({ pages: ['mulch'] });
  assert.equal(result.state, 'committed', JSON.stringify(result));
  ({ sr } = await live(store));
  assert.deepEqual((await readIndex(store, sr.indexes['/lessons/query-index.json'])).rows, [
    ['/lessons/shed-tools', 'tools', 'Tools'],
  ]);
  publisher.close();
});

test('page fields: published in entry metadata only on pages that have them, and read by the index', async () => {
  const query =
    'version: 1\nindices:\n  lessons:\n    include: ["/lessons/**"]\n    target: /lessons.json\n    properties: [title, country, subtopics]\n';
  const { ws, store, publisher } = await setupQuery({ query });
  const fields = 'country: ge\nsubtopics: [plant_watering, watering]\n';
  await writeContent(ws, 'mulch.md', lessonPage('mulch', 'Mulch').replace('title: Mulch\n', `title: Mulch\n${fields}`));
  await writeContent(ws, 'tools.md', lessonPage('tools', 'Tools'));
  const result = await publisher.publish({ pages: ['mulch', 'tools'] });
  assert.equal(result.state, 'committed', JSON.stringify(result));
  const { sr, cr } = await live(store);
  assert.deepEqual(cr.entries['/lessons/mulch'].metadata.fields, {
    country: 'ge',
    subtopics: ['plant_watering', 'watering'],
  });
  assert.equal(
    Object.hasOwn(cr.entries['/lessons/tools'].metadata, 'fields'),
    false,
    'no fields key: the entry digest is as before',
  );
  assert.deepEqual((await readIndex(store, sr.indexes['/lessons.json'])).rows, [
    ['/lessons/mulch', 'Mulch', 'ge', '["plant_watering","watering"]'],
    ['/lessons/tools', 'Tools', '', ''],
  ]);
  publisher.close();
});

test('legacy code without query.yaml: site releases have no indexes field', async () => {
  const ws = await makeWorkspace();
  const store = createMemoryStore();
  const publisher = await open(ws, store);
  await publisher.init({});
  await publisher.publish({ pages: ['help'] });
  const { sr } = await live(store);
  assert.equal(sr.indexes, undefined);
  assert.ok(!store.keys().some((k) => k.startsWith('indexes/')));
  publisher.close();
});

test('code promotion builds from current content + new code; code rollback to code without query.yaml drops them', async () => {
  const ws = await makeWorkspace();
  const store = createMemoryStore();
  const publisher = await open(ws, store);
  await publisher.init({});
  const before = await live(store);
  await writeContent(ws, 'mulch.md', lessonPage('mulch', 'Mulch'));
  await publisher.publish({ pages: ['mulch'] });
  await writeFile(path.join(ws, 'query.yaml'), QUERY);
  git(ws, 'add', 'query.yaml');
  commitCode(ws, 'query config');
  const prepared = await publisher.prepareCode({});
  assert.equal(prepared.state, 'done', JSON.stringify(prepared));
  const promoted = await publisher.promoteCode({ codeRelease: prepared.codeRelease });
  assert.equal(promoted.state, 'committed', JSON.stringify(promoted));
  let { sr } = await live(store);
  assert.deepEqual((await readIndex(store, sr.indexes['/lessons/query-index.json'])).rows, [
    ['/lessons/mulch', 'mulch', 'Mulch'],
  ]);
  const rolled = await publisher.rollbackCode({ to: before.sr.code_release });
  assert.equal(rolled.state, 'committed', JSON.stringify(rolled));
  ({ sr } = await live(store));
  assert.equal(sr.indexes, undefined);
  publisher.close();
});

test('full rollback copies the target manifest (verified) with the current parent; a corrupt reused object refuses it', async () => {
  const { ws, store, publisher } = await setupQuery();
  await writeContent(ws, 'mulch.md', lessonPage('mulch', 'Mulch'));
  await publisher.publish({ pages: ['mulch'] });
  const target = await live(store);
  await writeContent(ws, 'mulch.md', lessonPage('mulch', 'Mulch, revised'));
  await publisher.publish({ pages: ['mulch'] });
  const current = await live(store);
  assert.notDeepEqual(current.sr.indexes, target.sr.indexes);

  // A corrupt object at the reused key: refused before the CAS, live unchanged.
  const corruptKey = indexKey(target.sr.indexes['/lessons/query-index.json'].digest);
  const tampered = {
    ...store,
    kind: store.kind,
    get: async (key) => (key === corruptKey ? { ...(await store.get(key)), body: Buffer.from('{}') } : store.get(key)),
    putCreateOnly: (...args) => store.putCreateOnly(...args),
    putIfMatch: (...args) => store.putIfMatch(...args),
  };
  const other = await open(ws, tampered, { dbPath: path.join(ws, '.foliwake', 'other.sqlite') });
  const refused = await other.rollback({ to: target.ref.site_release });
  assert.equal(refused.state, 'failed', JSON.stringify(refused));
  assert.equal(refused.code, 'PUBLISH_INDEX_INVALID');
  assert.equal((await live(store)).ref.generation, current.ref.generation);
  other.close();

  const result = await publisher.rollback({ to: target.ref.site_release });
  assert.equal(result.state, 'committed', JSON.stringify(result));
  const after = await live(store);
  assert.deepEqual(after.sr.indexes, target.sr.indexes);
  assert.equal(after.sr.parent, current.ref.site_release);
  publisher.close();
});

test('full rollback to a release without indexes copies the absence', async () => {
  const ws = await makeWorkspace();
  const store = createMemoryStore();
  const publisher = await open(ws, store);
  await publisher.init({});
  await publisher.publish({ pages: ['help'] });
  const legacy = await live(store);
  await writeFile(path.join(ws, 'query.yaml'), QUERY);
  git(ws, 'add', 'query.yaml');
  commitCode(ws, 'query config');
  const prepared = await publisher.prepareCode({});
  await publisher.promoteCode({ codeRelease: prepared.codeRelease });
  assert.ok((await live(store)).sr.indexes);
  const result = await publisher.rollback({ to: legacy.ref.site_release });
  assert.equal(result.state, 'committed', JSON.stringify(result));
  assert.equal((await live(store)).sr.indexes, undefined);
  publisher.close();
});

test('preview full and selected: indexes of the preview content under preview/, never on live', async () => {
  const { ws, store, publisher } = await setupQuery();
  await writeContent(ws, 'mulch.md', lessonPage('mulch', 'Mulch'));
  let result = await publisher.preview({});
  assert.equal(result.state, 'done', JSON.stringify(result));
  let ref = await readJson(store, 'refs/preview.json');
  let sr = await readJson(store, `preview/site-releases/${ref.site_release}.json`);
  assert.ok(sr.indexes['/lessons/query-index.json']);
  assert.deepEqual((await readIndex(store, sr.indexes['/lessons/query-index.json'], 'preview/')).rows, [
    ['/lessons/mulch', 'mulch', 'Mulch'],
  ]);
  assert.equal(
    (await store.get(indexKey(sr.indexes['/lessons/query-index.json'].digest))).status,
    'missing',
    'preview indexes are not live objects',
  );
  assert.equal(
    (await live(store)).sr.indexes['/query-index.json'].rows,
    0,
    'live index never contains preview content',
  );

  await writeContent(ws, 'tools.md', lessonPage('tools', 'Tools'));
  result = await publisher.preview({ pages: ['tools'] });
  assert.equal(result.state, 'done', JSON.stringify(result));
  ref = await readJson(store, 'refs/preview.json');
  sr = await readJson(store, `preview/site-releases/${ref.site_release}.json`);
  assert.deepEqual(
    (await readIndex(store, sr.indexes['/lessons/query-index.json'], 'preview/')).rows.map((r) => r[0]),
    ['/lessons/mulch', '/lessons/tools'],
  );
  publisher.close();
});

test('preview rebase: a lost preview CAS rebuilds the indexes for the new composition', async () => {
  const store = createMemoryStore();
  const wsA = await queryWorkspace();
  const wsB = await queryWorkspace();
  let interleave = null;
  const A = await open(wsA, store, {
    hooks: {
      beforeCas: async () => {
        const fn = interleave;
        interleave = null;
        if (fn) await fn();
      },
    },
  });
  await A.init({});
  const B = await open(wsB, store, { dbPath: path.join(wsB, '.foliwake', 'b.sqlite') });
  await writeContent(wsA, 'mulch.md', lessonPage('mulch', 'Mulch'));
  await writeContent(wsB, 'tools.md', lessonPage('tools', 'Tools'));
  interleave = async () => assert.equal((await B.preview({ pages: ['tools'] })).state, 'done');
  const result = await A.preview({ pages: ['mulch'] });
  assert.equal(result.state, 'done', JSON.stringify(result));
  assert.ok(A.history(result.operationId).some((h) => h.state === 'rebasing'));
  const ref = await readJson(store, 'refs/preview.json');
  const sr = await readJson(store, `preview/site-releases/${ref.site_release}.json`);
  assert.deepEqual(
    (await readIndex(store, sr.indexes['/lessons/query-index.json'], 'preview/')).rows.map((r) => r[0]),
    ['/lessons/mulch', '/lessons/tools'],
  );
  A.close();
  B.close();
});

test('content rebase onto a newer live rebuilds the indexes for the new pair and parent', async () => {
  const store = createMemoryStore();
  const wsA = await queryWorkspace();
  const wsB = await queryWorkspace();
  let interleave = null;
  const A = await open(wsA, store, {
    hooks: {
      beforeCas: async () => {
        const fn = interleave;
        interleave = null;
        if (fn) await fn();
      },
    },
  });
  await A.init({});
  const B = await open(wsB, store, { dbPath: path.join(wsB, '.foliwake', 'b.sqlite') });
  await writeContent(wsA, 'mulch.md', lessonPage('mulch', 'Mulch'));
  await writeContent(wsB, 'tools.md', lessonPage('tools', 'Tools'));
  let won;
  interleave = async () => {
    won = await B.publish({ pages: ['tools'] });
  };
  const result = await A.publish({ pages: ['mulch'] });
  assert.equal(won.state, 'committed');
  assert.equal(result.state, 'committed', JSON.stringify(result));
  const { sr } = await live(store);
  assert.equal(sr.parent, won.siteRelease);
  assert.deepEqual(
    (await readIndex(store, sr.indexes['/lessons/query-index.json'])).rows.map((r) => r[0]),
    ['/lessons/mulch', '/lessons/tools'],
  );
  A.close();
  B.close();
});

test('code rebase (content changed meanwhile) rebuilds the indexes from the newer content', async () => {
  const store = createMemoryStore();
  const wsA = await queryWorkspace();
  const wsB = await queryWorkspace();
  let interleave = null;
  const A = await open(wsA, store, {
    hooks: {
      beforeCas: async () => {
        const fn = interleave;
        interleave = null;
        if (fn) await fn();
      },
    },
  });
  await A.init({});
  await writeFile(path.join(wsA, 'query.yaml'), QUERY.replace('properties: [id, title]', 'properties: [title]'));
  git(wsA, 'add', 'query.yaml');
  commitCode(wsA, 'narrower lessons index');
  const prepared = await A.prepareCode({});
  const B = await open(wsB, store, { dbPath: path.join(wsB, '.foliwake', 'b.sqlite') });
  await writeContent(wsB, 'tools.md', lessonPage('tools', 'Tools'));
  interleave = async () => assert.equal((await B.publish({ pages: ['tools'] })).state, 'committed');
  const result = await A.promoteCode({ codeRelease: prepared.codeRelease });
  assert.equal(result.state, 'committed', JSON.stringify(result));
  assert.ok(A.history(result.operationId).some((h) => h.state === 'rebasing'));
  const { sr } = await live(store);
  const lessons = await readIndex(store, sr.indexes['/lessons/query-index.json']);
  assert.deepEqual(lessons.columns, ['path', 'title']);
  assert.deepEqual(lessons.rows, [['/lessons/tools', 'Tools']]);
  A.close();
  B.close();
});

// Writes after the first CAS of refs/live.json: no index object or site release is written again.
function writesAfterFirstCas(store, mark) {
  const log = store.log.slice(mark);
  const first = log.findIndex(([op, key]) => op === 'putIfMatch' && key === 'refs/live.json');
  assert.ok(first >= 0, 'a CAS was sent');
  return log.slice(first + 1).filter(([op, key]) => op === 'putCreateOnly' && /^(indexes|site-releases)\//.test(key));
}

for (const when of ['after', 'before']) {
  test(`ambiguous CAS (${when === 'after' ? 'applied' : 'not applied'}): recovery reuses the prepared release; no index is rebuilt; identical CAS bytes`, async () => {
    const ws = await queryWorkspace();
    const memory = createMemoryStore();
    const { store, calls } = recordingCas(memory);
    const publisher = await open(ws, store);
    await publisher.init({});
    await writeContent(ws, 'mulch.md', lessonPage('mulch', 'Mulch'));
    memory.injectFault({ op: 'putIfMatch', key: 'refs/live.json', when, kind: 'ambiguous' });
    const mark = memory.log.length;
    const casBefore = calls.length;
    const result = await publisher.publish({ pages: ['mulch'] });
    assert.equal(result.state, 'committed', JSON.stringify(result));
    assert.ok(publisher.history(result.operationId).some((h) => h.state === 'commit_unknown'));
    assert.deepEqual(writesAfterFirstCas(memory, mark), [], 'nothing rebuilt after the CAS was sent');
    const sent = calls.slice(casBefore);
    assert.equal(sent.length, when === 'after' ? 1 : 2);
    assert.ok(
      sent.every((call) => call.body === sent[0].body && call.token === sent[0].token),
      'identical CAS bytes and precondition',
    );
    const releaseWrites = memory.log
      .slice(mark)
      .filter(([op, key]) => op === 'putCreateOnly' && /^site-releases\//.test(key));
    assert.equal(releaseWrites.length, 1, 'one site release prepared');
    const { sr, ref } = await live(memory);
    assert.equal(ref.site_release, result.siteRelease);
    assert.equal(JSON.parse(sent[0].body).site_release, result.siteRelease);
    assert.deepEqual((await readIndex(memory, sr.indexes['/lessons/query-index.json'])).rows, [
      ['/lessons/mulch', 'mulch', 'Mulch'],
    ]);
    publisher.close();
  });
}

test('restart: a crash at commit_pending is recovered with the prepared release; recovery writes no index or release', async () => {
  const ws = await queryWorkspace();
  const memory = createMemoryStore();
  const { store, calls } = recordingCas(memory);
  let armed = false;
  const publisher = await open(ws, store, {
    hooks: {
      beforeCas: async () => {
        if (armed) {
          armed = false;
          throw new Error('simulated crash');
        }
      },
    },
  });
  await publisher.init({});
  await writeContent(ws, 'mulch.md', lessonPage('mulch', 'Mulch'));
  armed = true;
  await assert.rejects(publisher.publish({ pages: ['mulch'] }), /simulated crash/);
  const prepared = memory.log.filter(([op, key]) => op === 'putCreateOnly' && /^site-releases\//.test(key)).at(-1)[1];
  publisher.close();
  const fresh = await open(ws, store);
  const mark = memory.log.length;
  const casBefore = calls.length;
  const report = await fresh.recover();
  assert.equal(report.operations[0].state, 'committed', JSON.stringify(report));
  assert.deepEqual(
    memory.log.slice(mark).filter(([op, key]) => op === 'putCreateOnly' && /^(indexes|site-releases)\//.test(key)),
    [],
  );
  assert.equal(calls.length, casBefore + 1);
  const { sr, ref } = await live(memory);
  assert.equal(`site-releases/${ref.site_release}.json`, prepared, 'the release prepared before the crash');
  assert.deepEqual((await readIndex(memory, sr.indexes['/lessons/query-index.json'])).rows, [
    ['/lessons/mulch', 'mulch', 'Mulch'],
  ]);
  fresh.close();
});

test('a limit refuses the publication before the CAS; live keeps its release', async () => {
  const { ws, store, publisher } = await setupQuery();
  await writeContent(
    ws,
    'help.md',
    helpPage('x').replace('title: Help', `title: Help\ndescription: ${'d'.repeat(1001)}`),
  );
  const before = await live(store);
  const result = await publisher.publish({ pages: ['help'] });
  assert.equal(result.state, 'failed', JSON.stringify(result));
  assert.equal(result.code, 'PUBLISH_INDEX_LIMIT');
  assert.match(
    result.message,
    /"default" \(\/query-index\.json\).*description value of 1001 characters on page "help" \(\/help\)/,
  );
  const shown = operationResult(result, { scrub: scrubberFor({ words: [] }), live: true });
  assert.match(shown.message, /"default" .* has a description value of 1001 characters on page "help" \(<path>\);/);
  assert.equal((await live(store)).ref.generation, before.ref.generation);
  publisher.close();
});
