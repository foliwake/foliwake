// The Pages answers on a site of 6,000 synthetic pages, shaped like a lessons site: the first answer reads
// the releases once; the answers after it work on the kept view and stay fast. The budgets are wide (a
// slow CI machine is several times slower than a laptop); the timings are printed as diagnostics.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { createCaller } from '../../dist/core/index.js';
import { asRole } from './helpers.js';
import { HEADER, edited, pagesTreeSite } from './pages-tree-site.js';

const TOPICS = 40;
const LESSONS = 50;
const LANGS = ['ru', 'en', 'ka'];
const PAGES = TOPICS * LESSONS * LANGS.length;
/** The first answer: the releases read and the view built. */
const FIRST_MS = 10_000;
/** Every answer after it, each. */
const WARM_MS = 500;

function largeSite() {
  const pages = [{ id: 'header', path: HEADER, title: 'Header' }];
  for (let t = 0; t < TOPICS; t += 1) {
    for (let l = 0; l < LESSONS; l += 1) {
      for (const lang of LANGS) {
        const id = `t${t}-l${l}-${lang}`;
        const subject = 'о правилах дорожного движения и знаках приоритета';
        const title = `Тема ${t}: урок ${l} ${subject} (${lang})`;
        pages.push({ id, path: `/lessons/ge/topic-${t}/lesson-${l}/${lang}`, title, fields: { order: String(l) } });
      }
    }
  }
  return pages;
}

async function timed(what, run, timings) {
  const start = performance.now();
  const answer = await run();
  timings.push([what, Math.round(performance.now() - start)]);
  return answer;
}

describe(`the Pages answers on ${PAGES} pages`, { timeout: 120_000 }, () => {
  let s;
  let core;
  let preview;
  const timings = [];

  before(async () => {
    s = await pagesTreeSite();
    core = createCaller(s.runtime, { grant: asRole('acme', 'admin') });
    const pages = largeSite();
    await s.acme.release('live', pages);
    const changed = pages.filter((_, i) => i % 97 === 0).map((page) => page.id);
    preview = await s.acme.release('preview', edited(pages, changed));
  });
  after(() => s?.close());

  test(`the first answer within ${FIRST_MS} ms, every later one within ${WARM_MS} ms`, async (t) => {
    const top = await timed('tree / (first)', () => core.pages.tree({ site: 'acme', path: '/', preview }), timings);
    assert.equal(top.folder.pages, PAGES + 1);
    assert.equal(top.folder.toPublish, top.attention.total);
    const warm = [
      ['tree /', () => core.pages.tree({ site: 'acme', path: '/', preview })],
      ['tree /lessons/ge', () => core.pages.tree({ site: 'acme', path: '/lessons/ge' })],
      ['tree a lesson', () => core.pages.tree({ site: 'acme', path: '/lessons/ge/topic-7/lesson-3' })],
      ['list, first 50', () => core.pages.list({ site: 'acme', limit: 50 })],
      ['list, to publish', () => core.pages.list({ site: 'acme', filter: 'toPublish', limit: 500 })],
      ['search in titles', () => core.pages.search({ site: 'acme', q: 'урок 4 о правилах' })],
      ['search in paths', () => core.pages.search({ site: 'acme', q: 'topic-3/lesson-1' })],
      [
        'changes of a folder',
        () => core.channels.changes({ site: 'acme', preview, select: { folders: ['/lessons'] } }),
      ],
    ];
    for (const [what, run] of warm) await timed(what, run, timings);
    const list = await core.pages.list({ site: 'acme', limit: 50 });
    let cursor = list.cursor;
    for (let i = 0; i < 5; i += 1)
      cursor = (await timed('list, next 50', () => core.pages.list({ site: 'acme', limit: 50, cursor }), timings))
        .cursor;
    t.diagnostic(timings.map(([what, ms]) => `${what}: ${ms} ms`).join('; '));
    assert.ok(timings[0][1] < FIRST_MS, `first answer ${timings[0][1]} ms`);
    for (const [what, ms] of timings.slice(1)) assert.ok(ms < WARM_MS, `${what}: ${ms} ms`);
  });

  test('every folder counts what its subfolders count', async () => {
    const ge = await core.pages.tree({ site: 'acme', path: '/lessons/ge' });
    assert.equal(ge.folders.length, TOPICS);
    const sum = (key) => ge.folders.reduce((total, folder) => total + folder[key], 0);
    assert.equal(ge.folder.pages, sum('pages'));
    assert.equal(ge.folder.toPublish, sum('toPublish'));
  });
});
