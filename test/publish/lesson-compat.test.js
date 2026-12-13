// Live content may not go live with a code release that lacks the
// lesson component. Both releases
// carry HTML contract 1, so the version number alone cannot tell them apart.
// Preview is not blocked here: preview code is chosen per
// branch and checked by the origin (test/integration/lesson-branch-preview.test.js).
// The "legacy" code release below is the current one minus `lesson`, as a
// site initialized before the lesson component existed has it.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { canonicalBytes, digestBytes } from '../../dist/shared/canonical.js';
import { codeReleaseId, liveRefRecord, newSiteReleaseId } from '../../dist/publish/records.js';
import { REPO, cleanupAll, live, readJson, setup, writes } from './helpers.js';

after(cleanupAll);

const LESSON_FIXTURE = path.join(REPO, 'test/fixtures/content/lesson/content/lesson.md');

async function addLessonPage(ws) {
  await writeFile(path.join(ws, 'content', 'lesson.md'), await readFile(LESSON_FIXTURE, 'utf8'));
  await mkdir(path.join(ws, 'content', 'images'), { recursive: true });
  await copyFile(path.join(REPO, 'test/fixtures/content/lesson/content/images/road.jpg'), path.join(ws, 'content', 'images', 'road.jpg'));
  // The fixture links to /other; keep the link target known.
  await writeFile(path.join(ws, 'content', 'other.md'), '---\nid: other\npath: /other\ntitle: Other\n---\n\n# Other\n');
}

// Makes live point at a copy of the current code release whose descriptor
// lacks `lesson` (and without the lesson files), through a normal CAS.
async function installLegacyCodeRelease(store) {
  const current = await live(store);
  const code = await readJson(store, `code-releases/${current.sr.code_release}.json`);
  const descriptor = await readJson(store, `code/${current.sr.code_release}/components/components.json`);
  delete descriptor.components.lesson;
  const descriptorBytes = Buffer.from(`${JSON.stringify(descriptor, null, 2)}\n`);
  const files = {};
  for (const [file, digest] of Object.entries(code.files)) {
    if (file.startsWith('components/lesson/')) continue;
    files[file] = file === 'components/components.json' ? digestBytes(descriptorBytes) : digest;
  }
  const record = { ...code, files };
  const cdId = codeReleaseId(record);
  for (const file of Object.keys(files)) {
    const bytes = file === 'components/components.json'
      ? descriptorBytes
      : (await store.get(`code/${current.sr.code_release}/${file}`)).body;
    await store.putCreateOnly(`code/${cdId}/${file}`, bytes, 'application/octet-stream');
  }
  await store.putCreateOnly(`code-releases/${cdId}.json`, canonicalBytes(record), 'application/json');
  const srId = newSiteReleaseId();
  await store.putCreateOnly(
    `site-releases/${srId}.json`,
    canonicalBytes({ ...current.sr, code_release: cdId, parent: current.ref.site_release, operation: { id: 'op_legacy', kind: 'code_release', pages: [] } }),
    'application/json',
  );
  const ref = await store.get('refs/live.json');
  const next = liveRefRecord({
    site: current.ref.site,
    generation: current.ref.generation + 1,
    siteRelease: srId,
    operation: 'op_legacy',
    committedAt: new Date().toISOString(),
  });
  const cas = await store.putIfMatch('refs/live.json', canonicalBytes(next), ref.token, 'application/json');
  assert.equal(cas.status, 'ok');
  return cdId;
}

test('the current code release declares lesson; lesson pages publish and preview', async () => {
  const { ws, store, publisher } = await setup();
  await addLessonPage(ws);
  const descriptor = await readJson(store, `code/${(await live(store)).sr.code_release}/components/components.json`);
  assert.deepEqual(descriptor.components.lesson, { css: true, js: true });
  const previewed = await publisher.preview({ pages: ['lesson'] });
  assert.equal(previewed.state, 'done', JSON.stringify(previewed));
  const published = await publisher.publish({ pages: ['lesson'] });
  assert.ok(['committed', 'done'].includes(published.state), JSON.stringify(published));
  publisher.close();
});

test('live code without lesson rejects a lesson publish before any upload; preview and hero/accordion are unaffected', async () => {
  const { ws, store, publisher } = await setup();
  await addLessonPage(ws);
  const legacy = await installLegacyCodeRelease(store);
  const before = await live(store);
  const mark = store.log.length;

  const published = await publisher.publish({ pages: ['lesson'] });
  assert.equal(published.state, 'failed');
  assert.equal(published.code, 'INCOMPATIBLE_HTML_CONTRACT');
  const refusal = `${legacy}.*page "lesson" uses component "lesson".*declared: accordion, embed, hero`;
  assert.match(published.message, new RegExp(refusal));
  assert.deepEqual(writes(store, mark), [], 'nothing uploaded or committed');
  assert.deepEqual((await live(store)).ref, before.ref);

  // Preview content is not tied to live code (branch preview).
  const previewed = await publisher.preview({ pages: ['lesson'] });
  assert.equal(previewed.state, 'done', JSON.stringify(previewed));
  assert.deepEqual((await live(store)).ref, before.ref);

  // Existing components are unaffected on the same legacy site.
  const ok = await publisher.publish({ pages: ['home', 'questions'] });
  assert.ok(['committed', 'done'].includes(ok.state), JSON.stringify(ok));
  assert.equal((await live(store)).sr.code_release, legacy);
  publisher.close();
});

test('a rebase onto a live site whose code lacks lesson is rejected too', async () => {
  const { ws, store, publisher } = await setup();
  await addLessonPage(ws);
  let legacy = null;
  const racing = await (await import('./helpers.js')).open(ws, store, {
    hooks: {
      // After the request validated against the current code release, live
      // moves to the legacy code release; the rebase must re-check.
      async beforeCas() {
        if (legacy === null) legacy = await installLegacyCodeRelease(store);
      },
    },
  });
  const result = await racing.publish({ pages: ['lesson'] });
  assert.equal(result.state, 'failed', JSON.stringify(result));
  assert.equal(result.code, 'INCOMPATIBLE_HTML_CONTRACT');
  assert.equal((await live(store)).sr.code_release, legacy);
  racing.close();
  publisher.close();
});
