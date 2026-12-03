#!/usr/bin/env node
// Preview-preserve end-to-end demo. TEST ONLY: an isolated
// stack (lib/stack.mjs): the isolated Drupal container :18889 (real Drupal, real module, real
// connector), a fresh foliwake-test-de-* bucket, Varnish foliwake-test-de-varnish-* with the real
// 15 s settle delay, the integration server as a child process with opt-in timings — plus two
// FIXTURE sources standing in for Google Docs (`gdocs`, /company) and Git Markdown (`github`,
// /lessons). Never touches a hosted server or the read-only stand on :8888.
//
//   node tools/demo/drupal-editor/preserve-e2e.mjs [--fresh-drupal]
//
// Flow (overnight spec WP4 steps 1–6):
//   1 full preview of mixed-source content (2 unpublished fixture pages, an unpublished edit of a
//     live Docs page, an unpublished previewed edit of another Drupal article);
//   2 save one Drupal article in the Drupal UI ("Save and update preview");
//   3 every unrelated preview page keeps its body/media; protected preview assets resolve;
//   4 the pinned review route serves exactly the target body;
//   5 publish only that article (Drupal UI); live body via Varnish, targeted purge paths, unrelated
//     unpublished content stays off live; content commit vs delivery completion reported;
//   6 stale source, stale preview, two concurrent updates, engine killed during an update.
// Output (no secrets): results.json, summary.md, timing reports, screenshots in the output folder.
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import { DRUPAL, ENGINE_PROXY_PORT, REPO, createStack, drupalContainer, mainBytes, sha256, sleep } from './lib/stack.mjs';
import { article, author, ensureAuthor, launchBrowser, saveArticle, textOf } from './lib/drupal.mjs';

const run = promisify(execFile);
const RUN = `pp-${new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '')}-${randomBytes(2).toString('hex')}`;
const OUT = path.join(process.env.DE_DEMO_OUT ?? path.join(os.tmpdir(), 'foliwake-preserve-demo'), RUN);
const TIMINGS = path.join(OUT, 'timings');
const T0 = Date.now();
const say = (line) => process.stdout.write(`[${((Date.now() - T0) / 1000).toFixed(1).padStart(6)}s] ${line}\n`);
const results = { run: RUN, steps: [], pointers: [], timings: {} };
let failures = 0;
const check = (step, ok, label) => {
  step.checks.push({ ok: Boolean(ok), label });
  if (!ok) failures += 1;
  say(`  ${ok ? 'ok  ' : 'FAIL'} ${label}`);
};
async function stepOf(id, title, fn) {
  const step = { id, title, checks: [], evidence: {}, error: null };
  results.steps.push(step);
  say(`== ${id} ${title}`);
  try {
    await fn(step);
  } catch (error) {
    step.error = error instanceof Error ? error.message : String(error);
    failures += 1;
    say(`  ERROR ${step.error}`);
  }
}

await mkdir(TIMINGS, { recursive: true });
const gitOut = async (...args) => (await run('git', ['-C', REPO, ...args])).stdout.trim();
results.versions = { head: await gitOut('rev-parse', 'HEAD'), dirty: (await gitOut('status', '--porcelain', '--', 'src', 'tools/demo')) !== '' };
say(`output ${OUT}; HEAD ${results.versions.head}${results.versions.dirty ? ' (+ uncommitted changes)' : ''}`);
if (process.argv.includes('--fresh-drupal')) {
  await run('bash', [path.join(REPO, 'tools/demo/drupal-editor/drupal-down.sh')]);
  await run('bash', [path.join(REPO, 'tools/demo/drupal-editor/drupal-up.sh')], { timeout: 300_000 });
}
results.drupalContainer = drupalContainer();
const s = await createStack({ scratch: OUT, log: say, extraSources: [{ id: 'gdocs', owns: ['/company'] }, { id: 'github', owns: ['/lessons'] }], env: { FOLIWAKE_INTEGRATION_TIMINGS_DIR: TIMINGS } });
results.bucket = s.bucket;
say(`bucket ${s.bucket}`);
const IMG = { 'road.jpg': path.join(REPO, 'content', 'images', 'road.jpg'), 'key.jpg': path.join(REPO, 'test', 'fixtures', 'content', 'f10', 'outside', 'key.jpg') };
const gdocs = (about) => [
  { nativeId: 'doc:about', path: '/company/about', title: 'About us', body: about, image: { name: 'about.jpg', file: 'key.jpg', alt: 'About' } },
  { nativeId: 'doc:approach', path: '/company/approach', title: 'Our approach', body: 'Approach: never published.' },
];
const github = ['basics', 'compost', 'seeds', 'pruning', 'night', 'grow-lamps'].map((slug, i) => ({ nativeId: `lesson:${slug}`, path: `/lessons/${slug}`, title: `Lesson ${slug}`, body: `Lesson ${i + 1}.`, ...(slug === 'grow-lamps' || slug === 'basics' ? { image: { name: `${slug}.jpg`, file: 'road.jpg', alt: slug } } : {}) }));
await s.writeExtra('gdocs', gdocs('About v1.'), 'g1', IMG);
await s.writeExtra('github', github, 'c1', IMG);

const { runCommand } = await import(`${REPO}/dist/cli/commands.js`);
const { runContentOperation } = await import(`${REPO}/dist/operations/content-operation.js`);
const { signAssertion } = await import(`${REPO}/dist/integration/assertion.js`);
const cli = async (name, args = [], extra = {}) => {
  const lines = [];
  const log = console.log;
  console.log = (...v) => lines.push(v.join(' '));
  try {
    const code = await runCommand({ name, args, options: { config: s.projectFile, site: 'a', json: true, ...extra } });
    return { code, json: lines.length ? JSON.parse(lines.join('\n')) : null };
  } finally {
    console.log = log;
  }
};
const channel = async (name) => {
  const prefix = name === 'preview' ? 'preview/' : '';
  const got = await s.store.get(`refs/${name}.json`);
  if (got.status !== 'ok') return null;
  const ref = JSON.parse(got.body.toString('utf8'));
  const sr = JSON.parse((await s.store.get(`${prefix}site-releases/${ref.site_release}.json`)).body.toString('utf8'));
  const cr = JSON.parse((await s.store.get(`${prefix}content-releases/${sr.content_release}.json`)).body.toString('utf8'));
  return { ref, sr, entries: cr.entries };
};
const identity = (entries) => Object.fromEntries(Object.entries(entries).map(([p, e]) => [p, JSON.stringify({ page: e.page_id, body: e.body, media: e.media })]));
const pointer = async (label) => {
  const live = await channel('live');
  const preview = await channel('preview');
  const p = { label, at: new Date().toISOString(), live: live ? { generation: live.ref.generation, siteRelease: live.ref.site_release } : null, preview: preview ? { generation: preview.ref.generation, siteRelease: preview.ref.site_release } : null };
  results.pointers.push(p);
  return p;
};
const iat = () => Math.floor(Date.now() / 1000);
const actor = (kind, pages, related = []) => {
  const at = iat();
  return { uid: '1', name: 'admin', iat: at, assertion: signAssertion(s.serviceToken, 'umami', kind, '1', pages, at, related) };
};
const key = (label) => `${label}-${Date.now()}-${randomBytes(3).toString('hex')}`;
const TERMINAL = new Set(['preview-ready', 'succeeded', 'failed', 'precommit-rejected']);
async function done(id, timeoutMs = 240_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const c = await s.command(id);
    if (c && TERMINAL.has(c.state)) return c;
    if (Date.now() > deadline) throw new Error(`command ${id} still ${c?.state}`);
    await sleep(250);
  }
}
const apiUpdate = async (pages) => (await s.api('POST', '/commands', { kind: 'update-preview', idempotencyKey: key('upd'), actor: actor('update-preview', pages), pages })).json.commandId;
const apiConfirm = async (targetId, pages) => {
  const posted = await s.api('POST', `/reviews/${targetId}/confirm`, { idempotencyKey: key('conf'), actor: actor('confirm', pages) });
  return done(posted.json.commandId);
};
const apiPublish = async (recordId, pages) => {
  const posted = await s.api('POST', '/commands', { kind: 'publish-reviewed', idempotencyKey: key('pub'), actor: actor('publish-reviewed', pages), pages, reviewRecord: recordId });
  return done(posted.json.commandId);
};
// Every object of a preview release resolves through the protected preview origin (media) and the store (bodies).
let previewOrigin;
const previewGet = (pathname) => new Promise((resolve, reject) => {
  const req = http.request({ host: '127.0.0.1', port: previewOrigin.address().port, path: pathname, headers: { host: 'preview.a.localhost' }, agent: false }, (res) => {
    const chunks = [];
    res.on('data', (c) => chunks.push(c));
    res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
  });
  req.on('error', reject);
  req.end();
});

let A;
let Y;
let before = null;
let target = null;
try {
  await ensureAuthor('editor2');
  A = await article(18, 'en'); // the oatmeal article, as in the hosted observation
  Y = await article(12, 'en');
  const { startSitesOrigin } = await import('@foliwake/origin/server');
  previewOrigin = await startSitesOrigin({ channel: 'preview', port: 0, sites: [{ id: 'a', store: s.store, liveHosts: ['a.localhost'], previewBaseHost: 'preview.a.localhost' }], log() {} });

  await stepOf('1', 'Full preview of mixed-source content; baseline live', async (step) => {
    check(step, (await cli('init')).code === 0, 'init');
    const synced = await cli('sync');
    check(step, synced.code === 0, `sync of umami, gdocs, github: ${synced.json?.results?.map((r) => `${r.source}=${r.status}`).join(', ')}`);
    const all = synced.json.results.flatMap((r) => r.items.map((i) => ({ source: r.source, page: i.page_id, path: i.path })));
    const full = await runContentOperation(s.site, { kind: 'preview', pages: null, requestedBy: 'demo' });
    check(step, full.result.state === 'done', `full preview ${full.result.siteRelease}`);
    const unpublished = ['/company/approach', '/lessons/grow-lamps'];
    const publish = await runContentOperation(s.site, { kind: 'publish', pages: all.filter((p) => !unpublished.includes(p.path)).map((p) => p.page), requestedBy: 'demo', expect: { preview: full.result.siteRelease }, wait: true });
    check(step, ['done', 'committed'].includes(publish.result.state), `baseline publish ${publish.result.siteRelease} (refresh ${publish.refresh?.state ?? 'n/a'})`);
    // Unpublished edits: About (Docs fixture) and Drupal article Y (saved in Drupal, previewed via an Update).
    await s.writeExtra('gdocs', gdocs('About v2: an unpublished edit.'), 'g2', IMG);
    check(step, (await cli('sync', [], { source: 'gdocs' })).code === 0, 'sync gdocs (About v2)');
    const full2 = await runContentOperation(s.site, { kind: 'preview', pages: null, requestedBy: 'demo' });
    check(step, full2.result.state === 'done', `full preview with the About edit ${full2.result.siteRelease}`);
    await s.startEngine();
    await saveArticle(Y.nid, 'en', { title: `${Y.title} [unpublished edit]` });
    const y = await done(await apiUpdate([{ uuid: Y.uuid, lang: 'en' }]));
    check(step, y.state === 'preview-ready', `Update preview of article ${Y.nid} (unpublished edit): ${y.state}`);
    before = await channel('preview');
    const live = await channel('live');
    for (const p of unpublished) check(step, before.entries[p] && !live.entries[p], `${p}: in preview, not live`);
    check(step, before.entries['/company/about'].body !== live.entries['/company/about'].body, '/company/about: unpublished edit in preview');
    step.evidence.pointer = await pointer('before the selected update');
  });

  await stepOf('2', 'Save one Drupal article in the Drupal UI ("Save and update preview")', async (step) => {
    const browser = await launchBrowser();
    const admin = await author(browser, { reviewOrigin: `http://127.0.0.1:${ENGINE_PROXY_PORT}`, reviewUser: s.reviewUser, reviewPassword: s.reviewPassword });
    const page = admin.page;
    await page.goto(`${DRUPAL}/node/${A.nid}/edit`, { waitUntil: 'domcontentloaded' });
    const title = `${A.title} Dashka test string`;
    await page.fill('#edit-title-0-value', title);
    const clicked = Date.now();
    await Promise.all([page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 120_000 }), page.click('input[type=submit][value="Save and update preview"]')]);
    const saved = Date.now();
    const id = /\b(cmd_[0-9a-f]{32})\b/.exec(await textOf(page, 'body'))?.[1];
    check(step, Boolean(id), `Drupal saved and started ${id} (form submit ${saved - clicked} ms)`);
    const cmd = await done(id);
    const ready = Date.now();
    check(step, cmd.state === 'preview-ready', `engine command ${cmd.state}`);
    target = cmd.reviewTarget;
    // The Drupal node tab shows "Preview ready" only when the author's page polls / reloads it.
    let uiReady = null;
    for (let i = 0; i < 120 && !uiReady; i++) {
      await page.goto(`${DRUPAL}/node/${A.nid}/foliwake`, { waitUntil: 'domcontentloaded' });
      if (/Preview ready/.test(await textOf(page, 'main'))) uiReady = Date.now();
      else await sleep(1000);
    }
    const rows = s.engineCommands('command_id = ?', id);
    const row = rows[0] ?? {};
    results.timings.update = { formSubmitMs: saved - clicked, commandCreatedAt: row.created_at ?? null, clickToEngineReadyMs: ready - clicked, clickToUiReadyMs: uiReady ? uiReady - clicked : null, note: 'engine ready = the demo polled GET /commands every 250 ms; UI ready = node tab reloaded every 1 s (Drupal-side display, not engine work)' };
    await page.screenshot({ path: path.join(OUT, 'node-tab-preview-ready.png'), fullPage: true });
    await browser.close();
    step.evidence.target = target.targetId;
    step.evidence.pointer = await pointer('after the selected update');
  });

  await stepOf('3', 'Unrelated preview pages, edits, body/media and protected assets unchanged', async (step) => {
    const after = await channel('preview');
    const was = identity(before.entries);
    const now = identity(after.entries);
    check(step, Object.keys(now).sort().join() === Object.keys(was).sort().join(), `same ${Object.keys(now).length} preview paths`);
    const changed = Object.keys(was).filter((p) => now[p] !== was[p]);
    step.evidence.changed = changed;
    const expected = new Set([target.pages[0].path, ...target.related.filter((r) => r.reason === 'list').map((r) => r.path)]);
    check(step, changed.every((p) => expected.has(p)), `changed only the article and its list page(s): ${changed.join(' ')}`);
    for (const p of ['/company/approach', '/lessons/grow-lamps', '/company/about', Object.keys(was).find((x) => JSON.parse(was[x]).page === target.related.find((r) => r.reason !== 'list')?.pageId) ?? '']) {
      if (p) check(step, now[p] === was[p], `${p}: identical body and media`);
    }
    check(step, after.sr.preview_update === 'selected' && after.sr.retained_from === before.ref.site_release, 'release marked selected, kept from the previous preview');
    let assets = 0;
    for (const [p, e] of Object.entries(after.entries)) {
      const page = await previewGet(p);
      if (page.status !== 200) check(step, false, `preview ${p} → ${page.status}`);
      for (const m of e.media) {
        const res = await previewGet(`/${m.replace(/^preview\//, '')}`);
        if (res.status !== 200 || sha256(res.body) !== m.slice('preview/media/'.length, 'preview/media/'.length + 64)) check(step, false, `asset ${m} → ${res.status}`);
        assets += 1;
      }
    }
    check(step, true, `every preview page answered 200 and ${assets} protected media requests matched their SHA-256`);
  });

  let record = null;
  await stepOf('4', 'Pinned review route serves exactly the target body', async (step) => {
    const page = target.pages[0];
    const res = await s.reviewFetch(`/review/${target.targetId}${page.path}`);
    const main = mainBytes(Buffer.from(await res.arrayBuffer()));
    check(step, res.status === 200 && main && sha256(main) === page.bodySha256, `review ${page.path}: sha256(<main>) = bodySha256 ${page.bodySha256.slice(0, 12)}…`);
    const conf = await apiConfirm(target.targetId, [{ uuid: A.uuid, lang: 'en' }]);
    check(step, conf.state === 'succeeded', `confirmed (${conf.reviewRecord?.recordId})`);
    record = conf.reviewRecord;
  });

  await stepOf('5', 'Publish only the reviewed article; live via Varnish; targeted purge; unrelated content stays off live', async (step) => {
    const liveBefore = await channel('live');
    const t = Date.now();
    const posted = await s.api('POST', '/commands', { kind: 'publish-reviewed', idempotencyKey: key('pub'), actor: actor('publish-reviewed', [{ uuid: A.uuid, lang: 'en' }]), pages: [{ uuid: A.uuid, lang: 'en' }], reviewRecord: record.recordId });
    let committedAt = null;
    for (;;) {
      const c = await s.command(posted.json.commandId);
      if (!committedAt && (c.state === 'committed-refresh-pending' || c.state === 'succeeded')) committedAt = Date.now();
      if (TERMINAL.has(c.state)) {
        check(step, c.state === 'succeeded', `publish ${c.state} (${c.refresh?.state ?? ''})`);
        break;
      }
      await sleep(100);
    }
    const delivered = Date.now();
    results.timings.publish = { contentCommitMs: committedAt - t, deliveryCompleteMs: delivered - t, settleDelayMs: s.settleDelayMs, note: 'content commit = command reached committed-refresh-pending (live CAS done); delivery complete = command succeeded after the immediate and the delayed final purge (real settle delay, not shortened)' };
    const liveAfter = await channel('live');
    const changed = Object.keys({ ...liveAfter.entries, ...liveBefore.entries }).filter((p) => JSON.stringify(liveAfter.entries[p]) !== JSON.stringify(liveBefore.entries[p]));
    check(step, changed.length === 1 && changed[0] === target.pages[0].path, `live changed only ${changed.join(' ')}`);
    const viaCache = await s.live(target.pages[0].path);
    const main = mainBytes(viaCache.body);
    check(step, viaCache.status === 200 && main && sha256(main) === target.pages[0].bodySha256, `Varnish serves the reviewed body (x-cache ${viaCache.headers['x-cache'] ?? '-'})`);
    for (const p of ['/company/approach', '/lessons/grow-lamps']) check(step, (await s.live(p)).status === 404, `${p} is not live (404 via Varnish)`);
    const about = mainBytes((await s.live('/company/about')).body)?.toString('utf8') ?? '';
    check(step, about.includes('About v1') && !about.includes('About v2'), '/company/about live is still v1');
    const db = s.publisherDb();
    try {
      const purges = db.prepare('SELECT urls, phase FROM purge_log WHERE operation_id = (SELECT operation_id FROM operations WHERE kind = ? ORDER BY created_at DESC LIMIT 1)').all('content_publish');
      step.evidence.purges = purges.map((r) => ({ phase: r.phase, urls: JSON.parse(r.urls) }));
      check(step, purges.length === 2 && purges.every((r) => JSON.stringify(JSON.parse(r.urls)) === JSON.stringify([target.pages[0].path])), `purges: ${purges.map((r) => `${r.phase} ${r.urls}`).join('; ')}`);
    } finally {
      db.close();
    }
    step.evidence.pointer = await pointer('after publishing the article');
  });

  await stepOf('6a', 'Stale source: a newer Drupal save after the review → refused, live unchanged', async (step) => {
    await saveArticle(A.nid, 'en', { title: `${A.title} stale-1` });
    const upd = await done(await apiUpdate([{ uuid: A.uuid, lang: 'en' }]));
    const conf = await apiConfirm(upd.reviewTarget.targetId, [{ uuid: A.uuid, lang: 'en' }]);
    await saveArticle(A.nid, 'en', { title: `${A.title} stale-2` });
    const liveBefore = await s.liveRef();
    const pub = await apiPublish(conf.reviewRecord.recordId, [{ uuid: A.uuid, lang: 'en' }]);
    check(step, pub.state !== 'succeeded' && /SOURCE_CHANGED/.test(pub.error?.code ?? ''), `publish refused: ${pub.error?.code}`);
    check(step, JSON.stringify(await s.liveRef()) === JSON.stringify(liveBefore), 'live unchanged');
  });

  await stepOf('6b', 'Stale preview: another update after the confirmation → PREVIEW_CHANGED', async (step) => {
    const upd = await done(await apiUpdate([{ uuid: A.uuid, lang: 'en' }]));
    const conf = await apiConfirm(upd.reviewTarget.targetId, [{ uuid: A.uuid, lang: 'en' }]);
    await saveArticle(Y.nid, 'en', { title: `${Y.title} [edit 2]` });
    const other = await done(await apiUpdate([{ uuid: Y.uuid, lang: 'en' }]));
    check(step, other.state === 'preview-ready', 'a second update moved the shared preview');
    const pub = await apiPublish(conf.reviewRecord.recordId, [{ uuid: A.uuid, lang: 'en' }]);
    check(step, pub.state !== 'succeeded' && /PREVIEW_CHANGED/.test(`${pub.error?.code} ${pub.error?.message}`), `publish refused: ${pub.error?.code}`);
  });

  await stepOf('6c', 'Two updates submitted back to back: both kept, unrelated pages untouched', async (step) => {
    const was = identity((await channel('preview')).entries);
    await saveArticle(A.nid, 'en', { title: `${A.title} concurrent-A` });
    await saveArticle(Y.nid, 'en', { title: `${Y.title} concurrent-Y` });
    const [ia, iy] = await Promise.all([apiUpdate([{ uuid: A.uuid, lang: 'en' }]), apiUpdate([{ uuid: Y.uuid, lang: 'en' }])]);
    const [ca, cy] = await Promise.all([done(ia), done(iy)]);
    check(step, ca.state === 'preview-ready' && cy.state === 'preview-ready', `${ca.state} / ${cy.state}`);
    const now = await channel('preview');
    const text = async (p) => (await s.store.get(`preview/blobs/sha256/${now.entries[p].body.slice(7)}`)).body.toString('utf8');
    check(step, (await text(ca.reviewTarget.pages[0].path)).includes('concurrent-A') && (await text(cy.reviewTarget.pages[0].path)).includes('concurrent-Y'), 'the current preview has both saves');
    const nowId = identity(now.entries);
    for (const p of ['/company/approach', '/lessons/grow-lamps', '/company/about']) check(step, nowId[p] === was[p], `${p} identical`);
  });

  await stepOf('6d', 'Engine killed during an Update: no partial preview; a retry keeps every unrelated page', async (step) => {
    const was = await channel('preview');
    await saveArticle(A.nid, 'en', { title: `${A.title} crash` });
    const id = await apiUpdate([{ uuid: A.uuid, lang: 'en' }]);
    for (let i = 0; i < 400; i++) {
      const c = await s.command(id);
      if (c.stage === 'preview' || c.state === 'preparing-preview' || TERMINAL.has(c.state)) break;
      await sleep(25);
    }
    s.engine.kill('SIGKILL');
    await s.engine.exited;
    const mid = await channel('preview');
    check(step, mid.ref.site_release === was.ref.site_release || mid.sr.retained_from === was.ref.site_release, `after the kill the preview is the previous one or a complete successor (${mid.ref.site_release})`);
    for (const e of Object.values(mid.entries)) if ((await s.store.get(`preview/blobs/sha256/${e.body.slice(7)}`)).status !== 'ok') check(step, false, `missing body ${e.body}`);
    await s.startEngine();
    const after = await done(id);
    step.evidence.killedCommand = { state: after.state, code: after.error?.code ?? null };
    check(step, ['preview-ready', 'failed'].includes(after.state), `the killed command ended ${after.state}${after.error ? ` (${after.error.code})` : ''} after restart`);
    const retry = await done(await apiUpdate([{ uuid: A.uuid, lang: 'en' }]));
    check(step, retry.state === 'preview-ready', 'a retry succeeds');
    const final = identity((await channel('preview')).entries);
    const wasId = identity(was.entries);
    for (const p of ['/company/approach', '/lessons/grow-lamps', '/company/about']) check(step, final[p] === wasId[p], `${p} identical`);
    step.evidence.pointer = await pointer('end');
  });
} finally {
  await s.stopEngine().catch(() => {});
  await new Promise((r) => previewOrigin?.close(() => r()) ?? r());
  // Timing reports of the engine commands (phase names and numbers only).
  const reports = [];
  for (const f of (await readdir(TIMINGS).catch(() => [])).sort()) reports.push({ file: f, report: JSON.parse(await readFile(path.join(TIMINGS, f), 'utf8')) });
  results.engineTimings = reports.map(({ file, report }) => ({ file, command: report.command, totalMs: report.totalMs, phases: report.phases.filter((p) => p.path.split('/').length <= 3).map((p) => ({ path: p.path, ms: p.totalMs, requests: p.counters['store.requests'] ?? 0, repeated: p.counters['store.repeat'] ?? 0 })) }));
  results.failures = failures;
  await writeFile(path.join(OUT, 'results.json'), `${JSON.stringify(results, null, 2)}\n`);
  const md = [`# Preview-preserve demo ${RUN}`, '', `HEAD ${results.versions.head}${results.versions.dirty ? ' (+ uncommitted)' : ''}; bucket ${results.bucket}; Drupal container ${results.drupalContainer}; failures ${failures}.`, ''];
  for (const st of results.steps) {
    md.push(`## ${st.id} ${st.title}${st.error ? ` — ERROR ${st.error}` : ''}`, '');
    for (const c of st.checks) md.push(`- ${c.ok ? 'PASS' : 'FAIL'} ${c.label}`);
    md.push('');
  }
  md.push('## Pointers', '', '| when | live gen / release | preview gen / release |', '|---|---|---|');
  for (const p of results.pointers) md.push(`| ${p.label} | ${p.live?.generation} / ${p.live?.siteRelease} | ${p.preview?.generation} / ${p.preview?.siteRelease} |`);
  md.push('', '## Timings', '', '```json', JSON.stringify(results.timings, null, 2), '```', '');
  await writeFile(path.join(OUT, 'summary.md'), md.join('\n'));
  await s.removeVarnish().catch(() => {});
  await s.close().catch(() => {});
  say(`done: ${failures} failure(s); ${OUT}`);
  process.exit(failures ? 1 : 0);
}
