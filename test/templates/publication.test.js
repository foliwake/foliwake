// The template rules over the whole resulting page set: publication, promotion and their retries.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import { canonicalBytes } from '../../dist/shared/canonical.js';
import { HTML_CONTRACT, contentReleaseId, contentReleaseRecord, entryDigest } from '../../dist/publish/records.js';
import { cleanupAll, helpPage, live, open, readJson, setup, writeContent } from '../publish/helpers.js';
import { LESSON, lessonPage, prepareCode, promoteCode, removeTemplate, writeTemplate } from './helpers.js';

after(cleanupAll);

const SCENE_BLOCK = JSON.stringify({ fields: [{ name: 'text', type: 'text' }] });

async function writeBlock(ws, name) {
  await mkdir(path.join(ws, 'components', name), { recursive: true });
  await writeFile(path.join(ws, 'components', name, `${name}.json`), SCENE_BLOCK);
  await writeFile(path.join(ws, 'components', name, `${name}.css`), '/* block */');
  const descriptorFile = path.join(ws, 'components/components.json');
  const descriptor = JSON.parse(await readFile(descriptorFile, 'utf8'));
  descriptor.components[name] = { css: true, js: false };
  await writeFile(descriptorFile, JSON.stringify(descriptor));
}

async function writeLessonContent(ws, source) {
  await mkdir(path.join(ws, 'content/lessons'), { recursive: true });
  await writeFile(path.join(ws, 'content/lessons/one.md'), source);
}

async function previewEntries(store) {
  const ref = await readJson(store, 'refs/preview.json');
  const siteRelease = await readJson(store, `preview/site-releases/${ref.site_release}.json`);
  const release = await readJson(store, `preview/content-releases/${siteRelease.content_release}.json`);
  return release.entries;
}

function codesOf(result) {
  return (result.diagnostics ?? []).map((diagnostic) => diagnostic.code);
}

async function publishedLessonSite(definition = LESSON) {
  const site = await setup();
  await writeTemplate(site.ws, 'lesson', definition);
  await promoteCode(site.publisher, site.ws);
  await writeLessonContent(site.ws, lessonPage());
  const published = await site.publisher.publish({ pages: ['lesson-one'], requestedBy: 'test' });
  assert.equal(published.state, 'committed', JSON.stringify(published));
  return site;
}

describe('publication', () => {
  test('the entry records the template, covered by its digest; a page without one has no field', async () => {
    const { store, publisher } = await publishedLessonSite();
    try {
      const { cr } = await live(store);
      assert.equal(cr.entries['/lessons/one'].metadata.template, 'lesson');
      const home = Object.values(cr.entries).find((entry) => entry.page_id !== 'lesson-one');
      if (home) assert.equal(Object.hasOwn(home.metadata, 'template'), false);
      const entry = cr.entries['/lessons/one'];
      const { template, ...metadata } = entry.metadata;
      assert.equal(template, 'lesson');
      assert.notEqual(entryDigest(entry, 1), entryDigest({ ...entry, metadata }, 1));
    } finally {
      publisher.close();
    }
  });

  test('a page naming a template the code lacks is refused at compile time, with its position', async () => {
    const { ws, store, publisher } = await setup();
    try {
      const before = await live(store);
      await writeLessonContent(ws, lessonPage());
      const result = await publisher.publish({ pages: ['lesson-one'], requestedBy: 'test' });
      assert.equal(result.state, 'failed');
      assert.equal(result.code, 'PUBLISH_CONTENT_INVALID');
      assert.deepEqual(result.diagnostics.map((d) => [d.code, d.line, d.column]), [['TEMPLATE_UNKNOWN', 5, 11]]);
      assert.deepEqual((await live(store)).ref, before.ref);
    } finally {
      publisher.close();
    }
  });

  test('a retained entry that breaks the rules refuses publication of another page', async () => {
    const { ws, store, publisher } = await publishedLessonSite();
    try {
      // Damage no publisher path can make: a retained entry naming a template the code lacks.
      const before = await live(store);
      const entries = structuredClone(before.cr.entries);
      entries['/lessons/one'].metadata.template = 'ghost';
      const record = contentReleaseRecord(entries, HTML_CONTRACT);
      const contentId = contentReleaseId(record);
      await store.putCreateOnly(`content-releases/${contentId}.json`, canonicalBytes(record), 'application/json');
      const siteRelease = { ...before.sr, content_release: contentId, parent: before.ref.site_release };
      const siteId = `sr_${'a'.repeat(32)}`;
      await store.putCreateOnly(`site-releases/${siteId}.json`, canonicalBytes(siteRelease), 'application/json');
      const { token } = await store.get('refs/live.json');
      await store.putIfMatch('refs/live.json', canonicalBytes({ ...before.ref, generation: before.ref.generation + 1, site_release: siteId }), token, 'application/json');

      await writeContent(ws, 'help.md', helpPage('Changed.'));
      const result = await publisher.publish({ pages: ['help'], requestedBy: 'test' });
      assert.equal(result.state, 'failed', JSON.stringify(result));
      assert.equal(result.code, 'TEMPLATE_UNKNOWN');
      assert.deepEqual(result.diagnostics.map((d) => [d.code, d.file]), [['TEMPLATE_UNKNOWN', '/lessons/one']]);
      assert.equal((await live(store)).ref.site_release, siteId, 'live is unchanged');
    } finally {
      publisher.close();
    }
  });

  test('the rules are repeated against the final code after a rebase', async () => {
    let interleave = null;
    const { ws, store, publisher } = await setup({
      hooks: {
        beforeCas: async () => {
          const run = interleave;
          interleave = null;
          if (run) await run();
        },
      },
    });
    const other = await open(ws, store, { dbPath: path.join(ws, '.foliwake', 'other.sqlite') });
    try {
      await writeTemplate(ws, 'lesson', LESSON);
      await promoteCode(publisher, ws);
      await writeTemplate(ws, 'lesson', { ...LESSON, paths: ['/other/**'] });
      const narrowed = await prepareCode(other, ws);

      let promoted;
      interleave = async () => {
        promoted = await other.promoteCode({ codeRelease: narrowed, requestedBy: 'test' });
      };
      await writeLessonContent(ws, lessonPage());
      const result = await publisher.publish({ pages: ['lesson-one'], requestedBy: 'test' });
      assert.equal(promoted.state, 'committed', JSON.stringify(promoted));
      assert.equal(result.state, 'failed', JSON.stringify(result));
      assert.equal(result.code, 'TEMPLATE_PATH');
      const after = await live(store);
      assert.equal(after.sr.code_release, narrowed);
      assert.equal(Object.hasOwn(after.cr.entries, '/lessons/one'), false);
    } finally {
      other.close();
      publisher.close();
    }
  });
});

describe('publish --expect of a preview compiled against prepared code', () => {
  const HELP = 'help';

  // Live code A and prepared code B both declare `lesson`, with different assets.
  async function siteWithTwoCodes(options) {
    const site = await setup(options);
    await writeTemplate(site.ws, 'lesson', LESSON, { css: '/* A */', js: '// A' });
    const codeA = await promoteCode(site.publisher, site.ws);
    await writeTemplate(site.ws, 'lesson', LESSON, { css: '/* B */', js: '// B' });
    const codeB = await prepareCode(site.publisher, site.ws);
    await writeLessonContent(site.ws, lessonPage());
    return { ...site, codeA, codeB };
  }

  async function previewed(publisher, pages, compilationCode) {
    const result = await publisher.preview({ pages, requestedBy: 'test', ...(compilationCode ? { compilationCode } : {}) });
    assert.equal(result.state, 'done', JSON.stringify(result));
    return result.siteRelease;
  }

  function publishReviewed(publisher, pages, reviewed) {
    return publisher.publish({ pages, requestedBy: 'test', expect: { preview: reviewed } });
  }

  test('a template page reviewed on prepared code is refused while live runs other code', async () => {
    const { store, publisher, codeA, codeB } = await siteWithTwoCodes();
    try {
      const reviewed = await previewed(publisher, ['lesson-one'], codeB);
      const before = await live(store);
      const result = await publishReviewed(publisher, ['lesson-one'], reviewed);
      assert.equal(result.state, 'failed', JSON.stringify(result));
      assert.equal(result.code, 'PUBLISH_PREVIEW_CHANGED');
      assert.ok(result.message.includes(codeA), result.message);
      assert.ok(result.message.includes(codeB), result.message);
      assert.deepEqual((await live(store)).ref, before.ref);
    } finally {
      publisher.close();
    }
  });

  test('promoting the reviewed code does not replace the review: the preview is prepared again', async () => {
    const { store, publisher, codeB } = await siteWithTwoCodes();
    try {
      const reviewed = await previewed(publisher, ['lesson-one'], codeB);
      assert.equal((await publisher.promoteCode({ codeRelease: codeB, requestedBy: 'test' })).state, 'committed');
      const refused = await publishReviewed(publisher, ['lesson-one'], reviewed);
      assert.equal(refused.code, 'PUBLISH_CODE_CHANGED', JSON.stringify(refused));

      const again = await previewed(publisher, ['lesson-one']);
      const published = await publishReviewed(publisher, ['lesson-one'], again);
      assert.equal(published.state, 'committed', JSON.stringify(published));
      const { sr, cr } = await live(store);
      assert.equal(sr.code_release, codeB);
      assert.equal(cr.entries['/lessons/one'].metadata.compiled_with, codeB);
    } finally {
      publisher.close();
    }
  });

  test('a preview compiled against live code is published with that code', async () => {
    const { store, publisher, codeA } = await siteWithTwoCodes();
    try {
      const reviewed = await previewed(publisher, ['lesson-one']);
      const published = await publishReviewed(publisher, ['lesson-one'], reviewed);
      assert.equal(published.state, 'committed', JSON.stringify(published));
      const { sr, cr } = await live(store);
      assert.equal(sr.code_release, codeA);
      assert.equal(cr.entries['/lessons/one'].metadata.compiled_with, codeA);
    } finally {
      publisher.close();
    }
  });

  test('a retry after live moves to other code refuses the reviewed publication', async () => {
    let interleave = null;
    const { ws, store, publisher, codeB } = await siteWithTwoCodes({
      hooks: {
        beforeCas: async () => {
          const run = interleave;
          interleave = null;
          if (run) await run();
        },
      },
    });
    const other = await open(ws, store, { dbPath: path.join(ws, '.foliwake', 'other.sqlite') });
    try {
      assert.equal(await prepareCode(other, ws), codeB);
      const reviewed = await previewed(publisher, ['lesson-one']);
      let promoted;
      interleave = async () => {
        promoted = await other.promoteCode({ codeRelease: codeB, requestedBy: 'test' });
      };
      const result = await publishReviewed(publisher, ['lesson-one'], reviewed);
      assert.equal(promoted.state, 'committed', JSON.stringify(promoted));
      assert.equal(result.state, 'failed', JSON.stringify(result));
      assert.equal(result.code, 'PUBLISH_CODE_CHANGED');
      const after = await live(store);
      assert.equal(after.sr.code_release, codeB);
      assert.equal(Object.hasOwn(after.cr.entries, '/lessons/one'), false);
    } finally {
      other.close();
      publisher.close();
    }
  });

  test('a page with no template and no site blocks keeps its entry and digest; --expect refuses the prepared code', async () => {
    const { ws, store, publisher, codeA, codeB } = await siteWithTwoCodes();
    try {
      await writeContent(ws, 'help.md', helpPage('Help.'));
      const reviewed = await previewed(publisher, [HELP], codeB);
      const previewedEntry = Object.values(await previewEntries(store)).find((entry) => entry.page_id === HELP);
      assert.deepEqual(Object.keys(previewedEntry.metadata).sort(), ['authoring', 'components', 'description', 'title']);

      const refused = await publishReviewed(publisher, [HELP], reviewed);
      assert.equal(refused.code, 'PUBLISH_PREVIEW_CHANGED', JSON.stringify(refused));
      assert.ok(refused.message.includes(codeA), refused.message);
      assert.ok(refused.message.includes(codeB), refused.message);

      const published = await publisher.publish({ pages: [HELP], requestedBy: 'test' });
      assert.equal(published.state, 'committed', JSON.stringify(published));
      const { sr, cr } = await live(store);
      assert.equal(sr.code_release, codeA);
      const liveEntry = Object.values(cr.entries).find((entry) => entry.page_id === HELP);
      assert.equal(entryDigest(liveEntry, 1), entryDigest({ ...previewedEntry, media: liveEntry.media }, 1));
    } finally {
      publisher.close();
    }
  });
});

describe('promotion', () => {
  test('narrowing paths: a retained entry fails TEMPLATE_PATH and live is unchanged', async () => {
    const { ws, store, publisher } = await publishedLessonSite();
    try {
      const before = await live(store);
      await writeTemplate(ws, 'lesson', { ...LESSON, paths: ['/courses/**'] });
      const narrowed = await prepareCode(publisher, ws);
      const result = await publisher.promoteCode({ codeRelease: narrowed, requestedBy: 'test' });
      assert.equal(result.state, 'failed', JSON.stringify(result));
      assert.equal(result.code, 'TEMPLATE_PATH');
      assert.deepEqual(result.diagnostics.map((d) => [d.code, d.file]), [['TEMPLATE_PATH', '/lessons/one']]);
      assert.deepEqual((await live(store)).ref, before.ref);
    } finally {
      publisher.close();
    }
  });

  test('narrowing blocks: a retained entry fails TEMPLATE_BLOCK by its recorded block names', async () => {
    const { ws, store, publisher } = await setup();
    try {
      await writeBlock(ws, 'scene');
      await writeTemplate(ws, 'lesson', { ...LESSON, blocks: ['scene'] });
      await promoteCode(publisher, ws);
      await writeLessonContent(ws, lessonPage('authoring: blocks-v2\n', { body: '# One\n\n:::scene\n\nHello.\n\n:::\n' }));
      const published = await publisher.publish({ pages: ['lesson-one'], requestedBy: 'test' });
      assert.equal(published.state, 'committed', JSON.stringify(published));

      const before = await live(store);
      await writeTemplate(ws, 'lesson', { ...LESSON, blocks: [] });
      const narrowed = await prepareCode(publisher, ws);
      const result = await publisher.promoteCode({ codeRelease: narrowed, requestedBy: 'test' });
      assert.equal(result.state, 'failed', JSON.stringify(result));
      assert.equal(result.code, 'TEMPLATE_BLOCK');
      assert.equal(result.diagnostics[0].component, 'scene');
      assert.deepEqual((await live(store)).ref, before.ref);
    } finally {
      publisher.close();
    }
  });

  test('widening paths over an untemplated live page leaves it alone: paths never assign a template', async () => {
    const { ws, store, publisher } = await publishedLessonSite();
    try {
      await writeContent(ws, 'help.md', helpPage('Help.'));
      assert.equal((await publisher.publish({ pages: ['help'], requestedBy: 'test' })).state, 'committed');
      const before = await live(store);
      await writeTemplate(ws, 'lesson', { ...LESSON, paths: ['/lessons/**', '/help'] });
      const widened = await prepareCode(publisher, ws);
      const result = await publisher.promoteCode({ codeRelease: widened, requestedBy: 'test' });
      assert.ok(['committed', 'done'].includes(result.state), JSON.stringify(result));
      assert.notDeepEqual((await live(store)).ref, before.ref);
    } finally {
      publisher.close();
    }
  });

  test('code that drops a template in use is refused by assertCompatible', async () => {
    const { ws, store, publisher } = await publishedLessonSite();
    try {
      const before = await live(store);
      await removeTemplate(ws, 'lesson');
      await writeFile(path.join(ws, 'styles/styles.css'), '/* another release than the first */\n');
      const dropped = await prepareCode(publisher, ws);
      const result = await publisher.promoteCode({ codeRelease: dropped, requestedBy: 'test' });
      assert.equal(result.state, 'failed', JSON.stringify(result));
      assert.equal(result.code, 'INCOMPATIBLE_HTML_CONTRACT');
      assert.match(result.message, /does not declare template\(s\) used by live content: lesson/);
      assert.deepEqual(codesOf(result), ['TEMPLATE_UNKNOWN']);
      assert.deepEqual((await live(store)).ref, before.ref);
    } finally {
      publisher.close();
    }
  });

  test('code rollback past the code that added a template in use is refused', async () => {
    const { store, publisher, init } = await publishedLessonSite();
    try {
      const before = await live(store);
      assert.ok(init);
      const first = await readJson(store, `site-releases/${before.sr.parent}.json`);
      const chainCode = first.code_release;
      const original = (await readJson(store, `site-releases/${first.parent}.json`)).code_release;
      assert.notEqual(chainCode, original);
      const result = await publisher.rollbackCode({ to: original, requestedBy: 'test' });
      assert.equal(result.state, 'failed', JSON.stringify(result));
      assert.equal(result.code, 'INCOMPATIBLE_HTML_CONTRACT');
      assert.deepEqual(codesOf(result), ['TEMPLATE_UNKNOWN']);
    } finally {
      publisher.close();
    }
  });

  test('unpublish and full rollback are not refused by the template rules', async () => {
    const { store, publisher } = await publishedLessonSite();
    try {
      const unpublished = await publisher.unpublish({ pages: ['lesson-one'], requestedBy: 'test' });
      assert.equal(unpublished.state, 'committed', JSON.stringify(unpublished));
      const { sr } = await live(store);
      const rolled = await publisher.rollback({ to: sr.parent, requestedBy: 'test' });
      assert.equal(rolled.state, 'committed', JSON.stringify(rolled));
    } finally {
      publisher.close();
    }
  });
});
