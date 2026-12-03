#!/usr/bin/env node
// End-to-end acceptance demo of the Drupal editor integration.
// TEST ONLY: everything runs
// against an isolated stack (lib/stack.mjs) and never touches a hosted
// server or the read-only stand on :8888.
//
//   node tools/demo/drupal-editor/e2e.mjs [--no-fresh-drupal] [--until=S5] [--only=S9,S10] [--keep-varnish]
//
// It recreates the isolated Drupal container (drupal-down.sh/drupal-up.sh),
// creates a fresh foliwake-test-de-* bucket, a Varnish container
// foliwake-test-de-varnish-*, the live origin and the integration server
// (its own process), then drives every scenario through the real Drupal UI
// (Playwright + system Chrome: real form tokens, real clicks) and prints a
// PASS/FAIL evidence table. Screenshots, results.json and the engine log go
// to the output folder (DE_DEMO_OUT, default $TMPDIR/foliwake-drupal-editor-demo/<run>).
//
// Secrets: read from ~/.foliwake-demo/drupal-editor/secrets.env, passed to
// the child process environment only, never printed or written to output.
// The bucket of the run is kept (named in the output); Varnish and the
// integration server are stopped at the end.
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import { DRUPAL, ENGINE_PROXY_PORT, REPO, baseline, createStack, drupalContainer, mainBytes, sha256, sleep } from './lib/stack.mjs';
import { addEmbeddedCopy, article, author, cron, ensureAuthor, launchBrowser, localRowByKey, localRows, readContainerFile, saveArticle, saveInPlace, textOf, writeContainerFile } from './lib/drupal.mjs';

const run = promisify(execFile);
const argv = new Set(process.argv.slice(2));
const until = [...argv].find((a) => a.startsWith('--until='))?.slice(8) ?? null;
// Iteration aid: run only these scenarios (the evidence of a full run needs every scenario).
const only = [...argv].find((a) => a.startsWith('--only='))?.slice(7).split(',') ?? null;
const RUN = `de-${new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '')}-${randomBytes(2).toString('hex')}`;
const OUT = process.env.DE_DEMO_OUT ? path.join(process.env.DE_DEMO_OUT, RUN) : path.join(os.tmpdir(), 'foliwake-drupal-editor-demo', RUN);
const SHOTS = path.join(OUT, 'screenshots');
const REVIEW_ORIGIN = `http://127.0.0.1:${ENGINE_PROXY_PORT}`;
const T0 = Date.now();
const say = (line) => process.stdout.write(`[${((Date.now() - T0) / 1000).toFixed(1).padStart(6)}s] ${line}\n`);

// ------------------------------------------------------------------ evidence

const results = [];
class Scenario {
  constructor(id, title) {
    this.id = id;
    this.title = title;
    this.checks = [];
    this.ev = {};
    this.error = null;
  }
  check(ok, label) {
    this.checks.push({ ok: Boolean(ok), label });
    say(`  ${ok ? 'ok  ' : 'FAIL'} ${label}`);
    return Boolean(ok);
  }
  set(key, value) {
    this.ev[key] = value;
  }
  get pass() {
    return !this.error && this.checks.length > 0 && this.checks.every((c) => c.ok);
  }
}
async function scenario(id, title, fn) {
  if (until && results.some((r) => r.id === until)) return null;
  if (only && !only.includes(id)) return null;
  const sc = new Scenario(id, title);
  results.push(sc);
  say(`== ${id} ${title}`);
  try {
    await fn(sc);
  } catch (error) {
    sc.error = error instanceof Error ? `${error.message}` : String(error);
    say(`  ERROR ${sc.error}`);
    if (error?.stack) say(error.stack.split('\n').slice(1, 4).join(' | '));
  }
  say(`== ${id}: ${sc.pass ? 'PASS' : 'FAIL'}`);
  return sc;
}

async function waitUntil(what, fn, { timeoutMs = 120_000, intervalMs = 1000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out after ${Math.round(timeoutMs / 1000)} s waiting for ${what}`);
    await sleep(intervalMs);
  }
}

const TERMINAL = new Set(['preview-ready', 'succeeded', 'failed', 'precommit-rejected']);

// ------------------------------------------------------------------ setup

await mkdir(SHOTS, { recursive: true });
say(`output ${OUT}`);
const gitOut = async (...args) => (await run('git', ['-C', REPO, ...args])).stdout.trim();
const versions = {
  head: await gitOut('rev-parse', 'HEAD'),
  engine: await gitOut('log', '-1', '--format=%H', '--', 'src/integration', 'src/publish'),
  module: await gitOut('log', '-1', '--format=%H', '--', 'integrations/drupal/foliwake'),
  dirty: (await gitOut('status', '--porcelain', '--', 'src', 'integrations', 'tools/demo/drupal-editor', 'plugins')) !== '',
};
say(`HEAD ${versions.head} engine ${versions.engine} module ${versions.module}${versions.dirty ? ' (+ uncommitted changes)' : ''}`);

if (!argv.has('--no-fresh-drupal')) {
  say('recreating the isolated Drupal container');
  await run('bash', [path.join(REPO, 'tools/demo/drupal-editor/drupal-down.sh')]);
  await run('bash', [path.join(REPO, 'tools/demo/drupal-editor/drupal-up.sh')], { timeout: 300_000 });
}
const container = drupalContainer();
say(`drupal container ${container}`);
// Module unit check (GET never resends) runs before the engine exists.
const moduleCheck = await run('docker', ['exec', '-w', '/opt/drupal/web', container, '../vendor/bin/drush', 'php:script', 'modules/custom/foliwake/tests/scripts/get-is-read-only.php']).then((r) => r.stdout, (e) => `${e.stdout ?? ''}\nFAILED ${e.message}`);

const s = await createStack({ scratch: OUT, log: say });
say(`bucket ${s.bucket}; project ${s.projectRoot}`);
await ensureAuthor('editor2');

const A = await article(11, 'en');
const X = await article(18, 'es');
const t = Date.now();
const base = await baseline(s);
const baseLive = await s.liveEntries();
say(`baseline: ${base.pages.length} pages live in ${base.live} (${Date.now() - t} ms, refresh ${JSON.stringify(base.refresh)})`);
// Another editor changes a Spanish article after the baseline (saved, not previewed):
// the next targets list it (and the Spanish list, without a proof) as related pages.
await saveArticle(18, 'es', { title: `${X.title} (otro editor)` });
await s.startEngine();
const browser = await launchBrowser();
const reviewLogin = { reviewOrigin: REVIEW_ORIGIN, reviewUser: s.reviewUser, reviewPassword: s.reviewPassword };
const admin = await author(browser, reviewLogin);
const editor2 = await author(browser, { ...reviewLogin, name: 'editor2' });
const shot = async (page, name) => {
  const file = path.join(SHOTS, `${name}.png`);
  await page.screenshot({ path: file, fullPage: true });
  return file;
};
const pageIdOf = (nativeId) => base.pages.find((p) => p.native_id === nativeId)?.page_id;
const pathOf = (nativeId) => base.pages.find((p) => p.native_id === nativeId)?.path;
const liveMain = async (pathname) => {
  const res = await s.live(pathname);
  const main = mainBytes(res.body);
  return { status: res.status, cache: res.headers['x-cache'] ?? null, sha: main ? sha256(main) : null, text: res.body.toString('utf8') };
};
const engineCalls = () => s.engineProxy.log.filter((e) => e.url.startsWith('/integration/'));

async function go(page, pathname) {
  const url = pathname.startsWith('http') ? pathname : `${DRUPAL}${pathname}`;
  for (let attempt = 1; ; attempt++) {
    const started = Date.now();
    try {
      const res = await page.goto(url, { waitUntil: 'domcontentloaded' });
      return { ms: Date.now() - started, status: res?.status() ?? null };
    } catch (error) {
      // The status page's own poll may reload it at the same moment (net::ERR_ABORTED): navigate again.
      if (attempt >= 3 || !/ERR_ABORTED|interrupted by another navigation/.test(String(error))) throw error;
    }
  }
}
async function submit(page, selector) {
  const started = Date.now();
  await Promise.all([page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 60_000 }), page.click(selector)]);
  return Date.now() - started;
}
const button = (value) => `input[type=submit][value="${value}"]`;
const cmdIdIn = (text) => /\b(cmd_[0-9a-f]{32})\b/.exec(text)?.[1] ?? null;
async function engineDone(id, timeoutMs = 180_000) {
  return waitUntil(`command ${id}`, async () => {
    const c = await s.command(id);
    return c && TERMINAL.has(c.state) ? c : null;
  }, { timeoutMs });
}
/** Polls the Drupal publishing status page (GET + reload) until `re` matches; returns the text. */
async function statusUntil(page, re, timeoutMs = 180_000) {
  return waitUntil(`status page ${re}`, async () => {
    await page.reload({ waitUntil: 'domcontentloaded' });
    const text = await textOf(page, 'main');
    return re.test(text) ? text : null;
  }, { timeoutMs, intervalMs: 1500 });
}
/** The engine commands of one publish submission from the Drupal status page URL. */
async function submissionOf(page) {
  const id = Number(/\/command\/(\d+)/.exec(page.url())?.[1]);
  const [publishRow] = await localRows({ id });
  const confirmRow = publishRow?.parent_key ? await localRowByKey(publishRow.parent_key) : null;
  return { localId: id, publishRow, confirmRow };
}
/** Node tab: Update preview (plain, saved content); returns the engine command id. */
async function nodeTabUpdate(page, nid, lang = 'en') {
  await go(page, `${lang === 'en' ? '' : `/${lang}`}/node/${nid}/foliwake`);
  const ms = await submit(page, button('Update preview'));
  const text = await textOf(page, 'main');
  return { id: cmdIdIn(text), ms, text };
}
/** Confirm page: tick the acknowledgement (and related pages), submit. */
async function confirmAndPublish(page, targetId, { related = [], query = '' } = {}) {
  await go(page, `/admin/content/website/publish/${targetId}${query}`);
  for (const id of related) await page.check(`input[name="related[${id}]"]`);
  await page.check('input[name="acknowledge"]');
  const ms = await submit(page, button('Publish to website'));
  return { ms, url: page.url() };
}

// ------------------------------------------------------------------ scenarios

let TA = null; // target of article A (S1a), reviewed in S1b/S2/S3
let firstReview = null;

await scenario('S1a', 'Entry point 1: article edit form "Save and update preview"', async (sc) => {
  const page = admin.page;
  await go(page, `/node/${A.nid}/edit`);
  const title = `${A.title} [reviewed v2]`;
  await page.fill('#edit-title-0-value', title);
  const ms = await submit(page, button('Save and update preview'));
  const text = await textOf(page, 'body');
  const id = cmdIdIn(text);
  sc.check(/Saved\. Update preview started/.test(text) && id, `Drupal saved and started update-preview ${id} (${ms} ms)`);
  const after = await article(A.nid, 'en');
  sc.check(after.title === title && after.vid > A.vid && after.latest === after.vid, `saved revision ${after.vid} with the new title (published, no draft)`);
  const cmd = await engineDone(id);
  sc.check(cmd.state === 'preview-ready' && cmd.reviewTarget, `engine ${id}: ${cmd.state} → target ${cmd.reviewTarget?.targetId}`);
  TA = cmd.reviewTarget;
  const page0 = TA.pages[0];
  sc.check(TA.pages.length === 1 && page0.uuid === A.uuid && page0.lang === 'en', 'the target holds exactly the edited article');
  sc.check(TA.freshness[0].proof.latest_revision === after.vid, `its proof is the saved revision ${after.vid}`);
  await go(page, `/node/${A.nid}/foliwake`);
  const tab = await textOf(page, 'main');
  sc.check(tab.includes(`Review version: ${TA.targetId}`) && /Last Update preview: Preview ready/.test(tab), 'the node tab shows the review version and "Preview ready"');
  sc.set('command', id);
  sc.set('target', TA.targetId);
  sc.set('previewRelease', TA.previewRelease);
  sc.set('screenshot', await shot(page, 's1a-node-tab'));
});

await scenario('S2', 'Toolbar on the real review route; <main> bytes = bodySha256', async (sc) => {
  if (!TA) throw new Error('no target from S1a');
  const page = admin.page;
  const [review] = await Promise.all([admin.context.waitForEvent('page'), page.click('a:has-text("Open preview of version")')]);
  await review.waitForLoadState('domcontentloaded');
  sc.check(review.url().startsWith(`${REVIEW_ORIGIN}/review/${TA.targetId}/`), `"Open preview" opened ${new URL(review.url()).pathname} in a new tab`);
  sc.check(await review.isVisible('aside[data-foliwake-review-toolbar]'), 'the toolbar is shown');
  sc.set('screenshot', await shot(review, 's2-review-toolbar'));
  const pathname = new URL(review.url()).pathname;
  const res = await s.reviewFetch(pathname);
  const html = Buffer.from(await res.arrayBuffer());
  const main = mainBytes(html);
  const header = res.headers.get('x-review-body-sha256');
  sc.check(res.status === 200 && header === TA.pages[0].bodySha256, `X-Review-Body-Sha256 = target bodySha256 (${header})`);
  sc.check(main && sha256(main) === TA.pages[0].bodySha256, `sha256(<main> bytes) = ${main ? sha256(main) : '-'}`);
  const text = html.toString('utf8');
  sc.check(text.indexOf('data-foliwake-review-toolbar') < text.indexOf('<main>') && !main.toString('utf8').includes('data-foliwake-review-toolbar'), 'the toolbar is outside <main>');
  sc.check(main.toString('utf8').includes('[reviewed v2]'), 'the reviewed bytes show the new title');
  sc.check(res.headers.get('cache-control') === 'no-store', 'no-store');
  firstReview = { pathname, sha: sha256(main), previewRelease: TA.previewRelease };
  sc.set('bodySha256', header);
  sc.set('reviewPath', pathname);
  admin.review = review;
});

await scenario('S1b', 'Entry point 2: toolbar "Edit in Drupal" and "Publish to live" (confirmation bound to the target)', async (sc) => {
  const review = admin.review;
  await Promise.all([review.waitForNavigation({ waitUntil: 'domcontentloaded' }), review.click('aside[data-foliwake-review-toolbar] a:has-text("Edit in Drupal")')]);
  const edit = new URL(review.url());
  sc.check(/^(\/[a-z]{2})?\/node\/11\/edit$/.test(edit.pathname) && edit.origin === DRUPAL, `"Edit in Drupal" opened ${edit.pathname}`);
  sc.check((await review.inputValue('#edit-title-0-value')).includes('[reviewed v2]'), 'the node edit form of the article is shown');
  await review.goto(`${REVIEW_ORIGIN}${firstReview.pathname}`);
  const before = s.engineCommands("kind IN ('confirm-review','publish-reviewed') AND review_target_id = ?", TA.targetId).length;
  await Promise.all([review.waitForNavigation({ waitUntil: 'domcontentloaded' }), review.click('aside[data-foliwake-review-toolbar] a:has-text("Publish to live")')]);
  const confirm = new URL(review.url());
  sc.check(confirm.pathname.endsWith(`/admin/content/website/publish/${TA.targetId}`), `"Publish to live" opened ${confirm.pathname}`);
  const text = await textOf(review, 'main');
  sc.check(text.includes(`Version ${TA.targetId} was prepared`) && text.includes('Unchanged since the preview'), 'the confirmation page is bound to that target and shows its freshness');
  sc.check(!(await review.isChecked('input[name="acknowledge"]')), 'an explicit acknowledgement is required (unticked)');
  sc.set('screenshot', await shot(review, 's1b-confirm-page'));
  const afterGet = s.engineCommands("kind IN ('confirm-review','publish-reviewed') AND review_target_id = ?", TA.targetId).length;
  sc.check(afterGet === before, 'GET on the toolbar link and the page created no command');
  await review.close();
});

let listEn = null;
await scenario('S5a', 'Related list page: shown unticked with its review link; a page without proof cannot be ticked', async (sc) => {
  listEn = TA.related.find((r) => r.nativeId === 'list:en');
  const listEs = TA.related.find((r) => r.nativeId === 'list:es');
  sc.check(listEn && listEn.selectable, `list:en is a related page (${listEn?.pageId}, reason ${listEn?.reason}, selectable)`);
  sc.check(listEs && !listEs.selectable && listEs.notVerifiable, `list:es is related without a proof: ${listEs?.notVerifiable}`);
  const page = admin.page;
  await go(page, `/admin/content/website/publish/${TA.targetId}`);
  sc.check(!(await page.isChecked(`input[name="related[${listEn.pageId}]"]`)), 'the list page is unticked on the confirmation page');
  sc.check(await page.isDisabled(`input[name="related[${listEs.pageId}]"]`), 'the list page without a proof cannot be ticked (disabled)');
  const link = await page.getAttribute(`tr:has(input[name="related[${listEn.pageId}]"]) a:has-text("Open preview")`, 'href');
  sc.check(link === listEn.reviewUrl, `its review link ${link}`);
  const res = await s.reviewFetch(new URL(link).pathname);
  const html = Buffer.from(await res.arrayBuffer());
  sc.check(res.status === 200 && html.toString('utf8').includes('Related page — not published unless you select it') && sha256(mainBytes(html)) === listEn.bodySha256, 'the related review page carries its own toolbar note and exact bytes');
  // The engine refuses a related page without proof (Drupal never offers it; checked at the API too).
  const { signAssertion } = await import(`${REPO}/dist/integration/assertion.js`);
  const iat = Math.floor(Date.now() / 1000);
  const pages = TA.pages.map((p) => ({ uuid: p.uuid, lang: p.lang }));
  const refused = await s.api('POST', `/reviews/${TA.targetId}/confirm`, { idempotencyKey: `demo-${randomBytes(4).toString('hex')}`, related: [listEs.pageId], actor: { uid: 1, name: 'admin', iat, assertion: signAssertion(s.serviceToken, 'umami', 'confirm', '1', pages, iat, [listEs.pageId]) } });
  sc.check(refused.status === 400 && refused.json?.error?.code === 'RELATED_NOT_VERIFIABLE', `engine: ticking it → ${refused.status} ${refused.json?.error?.code}`);
  sc.set('listPage', `${listEn.pageId} ${listEn.path}`);
  sc.set('screenshot', await shot(page, 's5a-related-unticked'));
});

const liveListBefore = await liveMain('/articles');
const liveABefore = await liveMain(pathOf(`${A.uuid}:en`));
await scenario('S3', 'Publish exactly the reviewed version (list unticked); Varnish serves the target bytes', async (sc) => {
  const page = admin.page;
  const before = await s.liveRef();
  const { ms, url } = await confirmAndPublish(page, TA.targetId);
  sc.check(/\/admin\/content\/website\/command\/\d+$/.test(new URL(url).pathname), `submitted in ${ms} ms → ${new URL(url).pathname}`);
  sc.set('screenshotSubmitted', await shot(page, 's3-status-submitted'));
  const text = await statusUntil(page, /Published(?!;)|failed|refused|stopped/);
  sc.check(/Review confirmed/.test(text) && /Published(?!;)/.test(text), 'Drupal shows "Review confirmed" and "Published"');
  const sub = await submissionOf(page);
  const confirmCmd = await s.command(sub.confirmRow.command_id);
  const publishCmd = await s.command(sub.publishRow.command_id);
  sc.check(confirmCmd.state === 'succeeded' && confirmCmd.reviewRecord?.targetId === TA.targetId, `confirm ${confirmCmd.commandId} → record ${confirmCmd.reviewRecord?.recordId}`);
  sc.check(publishCmd.state === 'succeeded' && publishCmd.relatedPages.length === 0, `publish ${publishCmd.commandId}: ${publishCmd.state}, related pages ticked: none`);
  sc.check(publishCmd.refresh?.state === 'done', 'cache refresh done (final purge acknowledged)');
  const after = await s.liveRef();
  sc.check(after.generation === before.generation + 1 && after.site_release === publishCmd.liveRelease, `live ${before.site_release} → ${after.site_release}`);
  const live = await liveMain(pathOf(`${A.uuid}:en`));
  sc.check(live.status === 200 && live.sha === TA.pages[0].bodySha256, `Varnish <main> sha256 ${live.sha} = target bodySha256 (x-cache ${live.cache})`);
  sc.check(live.text.includes('[reviewed v2]') && live.sha !== liveABefore.sha, 'the live page shows the new title');
  const list = await liveMain('/articles');
  sc.check(list.sha === liveListBefore.sha, `S5: the unticked list page is unchanged live (${list.sha})`);
  sc.set('confirm', confirmCmd.commandId);
  sc.set('publish', publishCmd.commandId);
  sc.set('liveRelease', after.site_release);
  sc.set('varnishSha', live.sha);
  sc.set('screenshot', await shot(page, 's3-status-published'));
});

// Article F (17): reviewed, then saved again with NO sync before Publish.
await scenario('S3b', 'Newer save after review, no sync → "newer saved changes", refused SOURCE_CHANGED, live unchanged', async (sc) => {
  const F = await article(17, 'en');
  const page = admin.page;
  const upd = await nodeTabUpdate(page, 17);
  sc.check(upd.id, `node tab Update preview → ${upd.id} (${upd.ms} ms)`);
  const cmd = await engineDone(upd.id);
  sc.check(cmd.state === 'preview-ready', `target ${cmd.reviewTarget?.targetId}`);
  const target = cmd.reviewTarget;
  const livePath = pathOf(`${F.uuid}:en`);
  await liveMain(livePath);
  const liveBefore = await liveMain(livePath);
  const refBefore = await s.liveRef();
  // The Drupal form validates against the local proof at submit; hold the engine's freshness
  // read of this article so the save lands between Drupal's check and the engine's.
  const hold = s.freshProxy.hold((url) => url.startsWith(`/foliwake/v1/freshness/${F.uuid}/en`));
  await go(page, `/admin/content/website/publish/${target.targetId}?pages=${F.uuid}:en`);
  await page.check('input[name="acknowledge"]');
  const ms = await submit(page, button('Publish to website'));
  await Promise.race([hold.reached, sleep(30_000)]);
  const saved = await saveArticle(17, 'en', { title: `${F.title} (saved after review)` });
  hold.release();
  const text = await statusUntil(page, /failed|refused|stopped|Published(?!;)/);
  const sub = await submissionOf(page);
  const confirmCmd = await s.command(sub.confirmRow.command_id);
  const publishCmd = await s.command(sub.publishRow.command_id);
  sc.check(confirmCmd.error?.code === 'SOURCE_CHANGED', `confirm ${confirmCmd.commandId}: ${confirmCmd.state} ${confirmCmd.error?.code} (saved revision ${saved.vid} after review of ${target.freshness[0].proof.latest_revision})`);
  sc.check(publishCmd.state === 'failed' && publishCmd.error?.code === 'SOURCE_CHANGED', `publish ${publishCmd.commandId}: ${publishCmd.state} ${publishCmd.error?.code}`);
  sc.check(/SOURCE_CHANGED/.test(text) && /nothing was published/.test(text), `Drupal (submitted in ${ms} ms): "${/Publishing failed[^—]*/.exec(text)?.[0]?.trim()}" with the code`);
  const refAfter = await s.liveRef();
  const liveAfter = await liveMain(livePath);
  sc.check(refAfter.site_release === refBefore.site_release && liveAfter.sha === liveBefore.sha, `live unchanged (${refAfter.site_release}, <main> ${liveAfter.sha})`);
  // "Newer saved changes" in all three places.
  await go(page, `/admin/content/website/publish/${target.targetId}?pages=${F.uuid}:en`);
  const confirmText = await textOf(page, 'main');
  sc.check(/Newer saved changes/.test(confirmText) && (await page.isDisabled(button('Publish to website'))), 'confirmation page: "Newer saved changes", Publish disabled');
  sc.set('screenshotConfirm', await shot(page, 's3b-confirm-newer-saved-changes'));
  await go(page, '/node/17/foliwake');
  sc.check(/Newer saved changes/.test(await textOf(page, 'main')), 'node tab: "Newer saved changes"');
  await go(page, '/admin/content/website');
  const row = await textOf(page, `tr:has(input[name="rows[${F.uuid}:en]"])`);
  sc.check(/Newer saved changes/.test(row), `publication page row: "${row.slice(0, 120)}…"`);
  sc.set('target', target.targetId);
  sc.set('confirm', confirmCmd.commandId);
  sc.set('publish', publishCmd.commandId);
  sc.set('screenshot', await shot(page, 's3b-website-newer-saved-changes'));
});

let TBC = null;
await scenario('S1c', 'Entry point 3: Website publication page — status, Open preview, one target for "Update selected previews", "Publish selected"', async (sc) => {
  const B = await article(12, 'en');
  const C = await article(13, 'en');
  await saveArticle(12, 'en', { title: `${B.title} [bulk]` });
  await saveArticle(13, 'en', { title: `${C.title} [bulk]` });
  const page = admin.page;
  await go(page, '/admin/content/website');
  await page.check(`input[name="rows[${B.uuid}:en]"]`);
  await page.check(`input[name="rows[${C.uuid}:en]"]`);
  const ms = await submit(page, button('Update selected previews'));
  const text = await textOf(page, 'body');
  const id = cmdIdIn(text);
  sc.check(/Update preview started for 2 page\(s\)/.test(text) && id, `one command ${id} for 2 rows (${ms} ms)`);
  const cmd = await engineDone(id);
  TBC = cmd.reviewTarget;
  sc.check(cmd.state === 'preview-ready' && TBC.pages.length === 2 && TBC.pages.every((p) => [B.uuid, C.uuid].includes(p.uuid)), `ONE target ${TBC?.targetId} with both pages`);
  sc.check(s.engineCommands("kind = 'update-preview' AND created_at >= ?", new Date(Date.now() - 600_000).toISOString()).filter((c) => JSON.parse(c.pages).some((p) => p.uuid === B.uuid)).length === 1, 'exactly one update-preview command names them');
  await go(page, '/admin/content/website');
  for (const [label, x] of [['B', B], ['C', C]]) {
    const row = await textOf(page, `tr:has(input[name="rows[${x.uuid}:en]"])`);
    const href = await page.getAttribute(`tr:has(input[name="rows[${x.uuid}:en]"]) a:has-text("Open preview")`, 'href');
    sc.check(row.includes(`Current: version ${TBC.targetId}`) && /Older version/.test(row) && /Revision \d+/.test(row), `${label} row: saved revision, preview "Current: version ${TBC.targetId}", live "Older version"`);
    sc.check(href && href.includes(`/review/${TBC.targetId}/`), `${label} row: Open preview → ${href}`);
  }
  const rowA = await textOf(page, `tr:has(input[name="rows[${A.uuid}:en]"])`);
  sc.check(/Same as preview/.test(rowA) || /Preview changed/.test(rowA), `A row after its publish: "${rowA.slice(0, 140)}"`);
  sc.set('screenshot', await shot(page, 's1c-website-publication'));
  // Publish selected across two targets → blocked.
  await page.check(`input[name="rows[${A.uuid}:en]"]`);
  await page.check(`input[name="rows[${B.uuid}:en]"]`);
  await submit(page, button('Publish selected'));
  sc.check(/Update the selected previews together, then review/.test(await textOf(page, 'body')), 'rows of different targets → "Update the selected previews together, then review"');
  await go(page, '/admin/content/website');
  await page.check(`input[name="rows[${B.uuid}:en]"]`);
  await page.check(`input[name="rows[${C.uuid}:en]"]`);
  await submit(page, button('Publish selected'));
  const url = new URL(page.url());
  sc.check(url.pathname.endsWith(`/admin/content/website/publish/${TBC.targetId}`) && (url.searchParams.get('pages') ?? '').split(',').length === 2, `"Publish selected" → the confirmation page of ${TBC.targetId} with the 2 selected pages`);
  sc.set('command', id);
  sc.set('target', TBC.targetId);
});

await scenario('S5b', 'Ticking the list page publishes it in the same publish', async (sc) => {
  if (!TBC) throw new Error('no target from S1c');
  const page = admin.page;
  const list = TBC.related.find((r) => r.nativeId === 'list:en');
  sc.check(list?.selectable, `list page ${list?.pageId} is related and selectable`);
  const before = await s.liveRef();
  const { ms } = await confirmAndPublish(page, TBC.targetId, { related: [list.pageId], query: `?pages=${TBC.pages.map((p) => `${p.uuid}:${p.lang}`).join(',')}` });
  const text = await statusUntil(page, /Published(?!;)|failed|refused|stopped/);
  sc.check(/Published(?!;)/.test(text) && text.includes(list.pageId), `Drupal: Published, related pages: ${list.pageId} (${ms} ms)`);
  const sub = await submissionOf(page);
  const publishCmd = await s.command(sub.publishRow.command_id);
  sc.check(publishCmd.state === 'succeeded' && publishCmd.relatedPages.length === 1 && publishCmd.relatedPages[0] === list.pageId, `publish ${publishCmd.commandId} with related ${publishCmd.relatedPages.join(',')}`);
  const after = await s.liveRef();
  sc.check(after.generation === before.generation + 1, `one live commit (${before.generation} → ${after.generation})`);
  const liveList = await liveMain('/articles');
  sc.check(liveList.sha === list.bodySha256 && liveList.text.includes('[bulk]'), `Varnish /articles <main> sha256 = related bodySha256 (${liveList.sha})`);
  for (const p of TBC.pages) {
    const live = await liveMain(p.path);
    sc.check(live.sha === p.bodySha256, `Varnish ${p.path} = target bodySha256`);
  }
  sc.set('publish', publishCmd.commandId);
  sc.set('liveRelease', after.site_release);
  sc.set('screenshot', await shot(page, 's5b-published-with-list'));
});

async function listChangeScenario(sc, { nid, change, what }) {
  const page = admin.page;
  const D = await article(nid, 'en');
  await go(page, `/node/${nid}/edit`);
  await page.fill('#edit-title-0-value', `${D.title} [list check]`);
  await submit(page, button('Save and update preview'));
  const id = cmdIdIn(await textOf(page, 'body'));
  const cmd = await engineDone(id);
  const target = cmd.reviewTarget;
  const list = target?.related.find((r) => r.nativeId === 'list:en');
  sc.check(cmd.state === 'preview-ready' && list?.selectable, `target ${target?.targetId} with selectable list ${list?.pageId}`);
  const liveBefore = await liveMain('/articles');
  const hold = s.freshProxy.hold((url) => url.startsWith('/foliwake/v1/freshness/list/en'));
  await go(page, `/admin/content/website/publish/${target.targetId}`);
  await page.check(`input[name="related[${list.pageId}]"]`);
  await page.check('input[name="acknowledge"]');
  await submit(page, button('Publish to website'));
  await Promise.race([hold.reached, sleep(60_000)]);
  const changed = await change();
  hold.release();
  const text = await statusUntil(page, /failed|refused|stopped|Published(?!;)/);
  const sub = await submissionOf(page);
  const confirmCmd = await s.command(sub.confirmRow.command_id);
  const publishCmd = await s.command(sub.publishRow.command_id);
  sc.check(confirmCmd.error?.code === 'SOURCE_CHANGED' && confirmCmd.error.message.includes('/articles'), `confirm ${confirmCmd.commandId}: ${confirmCmd.error?.code} — "${confirmCmd.error?.message.slice(0, 90)}…"`);
  sc.check(publishCmd.state === 'failed' && publishCmd.error?.code === 'SOURCE_CHANGED', `publish ${publishCmd.commandId}: ${publishCmd.state} ${publishCmd.error?.code}`);
  sc.check(/Related page \/articles/.test(text), 'Drupal names the page: "Related page /articles: …"');
  const liveAfter = await liveMain('/articles');
  sc.check(liveAfter.sha === liveBefore.sha, 'the live list is unchanged');
  await go(page, `/admin/content/website/publish/${target.targetId}`);
  sc.check(await page.isDisabled(`input[name="related[${list.pageId}]"]`), `the confirmation page now blocks the list (${what})`);
  sc.set('target', target.targetId);
  sc.set('change', changed);
  sc.set('confirm', confirmCmd.commandId);
  return page;
}

await scenario('S5c', 'List membership changed between review and publish (an article unpublished) → refused, page named', async (sc) => {
  const page = await listChangeScenario(sc, {
    nid: 14,
    what: 'membership',
    change: async () => {
      const r = await saveArticle(15, 'en', {}, { state: 'archived' });
      return `node 15 en archived (published: ${r.status})`;
    },
  });
  sc.set('screenshot', await shot(page, 's5c-list-membership-blocked'));
});

await scenario('S5d', "A list member's title changed between review and publish → refused, page named", async (sc) => {
  const page = await listChangeScenario(sc, {
    nid: 16,
    what: 'member title',
    change: async () => {
      const B = await article(12, 'en');
      await saveArticle(12, 'en', { title: `${B.title} (retitled)` });
      return 'node 12 en retitled';
    },
  });
  sc.set('screenshot', await shot(page, 's5d-list-title-blocked'));
});

const { readPreviewRelease } = await import(`${REPO}/dist/integration/release.js`);
/** The media keys (live form) of one page in the baseline live release (made from the A bytes). */
const baselineMedia = (pageId) => Object.values(baseLive).find((e) => e.page_id === pageId)?.media.slice().sort() ?? null;
/** Every review target that contains `pageId` (requested or related), with that page's media keys. */
async function targetsWithPage(pageId) {
  const db = s.integrationDb();
  let rows;
  try {
    rows = db.prepare('SELECT target_id, body FROM review_targets').all();
  } finally {
    db.close();
  }
  const out = [];
  for (const row of rows) {
    const body = JSON.parse(row.body);
    if (!body.pages.some((p) => p.pageId === pageId) && !body.related.some((r) => r.pageId === pageId)) continue;
    const release = await readPreviewRelease(s.store, body.previewRelease);
    const entry = Object.values(release.cr.entries).find((e) => e.page_id === pageId);
    out.push({ targetId: row.target_id, media: entry ? entry.media.map((k) => k.replace(/^preview\//, '')).sort() : null });
  }
  return out;
}
/** No target ever holds B: every target with the page carries exactly the media made from A. */
async function checkNoB(sc, pageIds) {
  for (const pageId of pageIds) {
    const a = baselineMedia(pageId);
    const targets = await targetsWithPage(pageId);
    const bad = targets.filter((t) => JSON.stringify(t.media) !== JSON.stringify(a));
    sc.check(a && a.length > 0 && bad.length === 0, `${pageId}: all ${targets.length} target(s) holding it carry the A media ${a?.join(',')}${bad.length ? `; DIFFERENT in ${bad.map((b) => b.targetId).join(',')}` : ''}`);
  }
}
/** Every review target's media keys (content-addressed). */
function allTargetMedia() {
  const db = s.integrationDb();
  try {
    return db.prepare('SELECT target_id, media_key FROM review_target_media').all();
  } finally {
    db.close();
  }
}
// B: a different but still valid JPEG of the SAME size (the connector checks the size and
// decodes the image): the first quantization table is changed (other pixels), nothing else.
const flip = (bytes) => {
  const b = Buffer.from(bytes);
  for (let i = 2; i + 4 < b.length && b[i] === 0xff;) {
    const marker = b[i + 1];
    const length = b.readUInt16BE(i + 2);
    if (marker === 0xdb) {
      for (let j = i + 5; j < i + 5 + 32; j++) b[j] = b[j] >= 250 ? b[j] - 3 : b[j] + 3;
      return b;
    }
    if (marker === 0xda) break;
    i += 2 + length;
  }
  throw new Error('no JPEG quantization table found');
};
async function directProof(uuid, lang) {
  const res = await fetch(`${DRUPAL}/foliwake/v1/freshness/${uuid}/${lang}`, { headers: { authorization: `Bearer ${s.env.DE_FRESH}` } });
  return res.json();
}

await scenario('S4a', 'A→B→A during the read (proxy serves B for one image file; freshness sees A) — deterministic', async (sc) => {
  const G = await article(18, 'en');
  const bytesA = await readContainerFile(G.file_path);
  const bytesB = flip(bytesA);
  const shaA = sha256(bytesA);
  const shaB = sha256(bytesB);
  sc.check(bytesA.length === bytesB.length && shaA !== shaB, `file ${G.file_url}: A ${shaA.slice(0, 12)}… / B ${shaB.slice(0, 12)}… (same size ${bytesA.length})`);
  const filePath = new URL(G.file_url, DRUPAL).pathname;
  const page = admin.page;
  // (i) B is served for ONE read: the update retries and ends with a target consistent with A, or fails.
  const before = (await directProof(G.uuid, 'en')).inputs.media.map((m) => m.sha256);
  const once = s.sourceProxy.rule({ match: (url) => url.split('?')[0] === filePath, method: 'GET', action: 'replace', body: bytesB, times: 1 });
  const upd = await nodeTabUpdate(page, 18);
  const cmd = await engineDone(upd.id);
  const afterProof = (await directProof(G.uuid, 'en')).inputs.media.map((m) => m.sha256);
  sc.check(once.hits === 1, `the connector read B once through the source proxy (${once.hits} hit)`);
  sc.check(before.includes(shaA) && afterProof.includes(shaA) && !afterProof.includes(shaB), 'the freshness endpoint (direct) reports A before and after');
  const stages = cmd.events.map((e) => e.stage).filter(Boolean);
  sc.check(cmd.state === 'preview-ready' ? stages.some((st) => /attempt 2/.test(st)) : cmd.error?.code === 'SOURCE_CHANGED_DURING_UPDATE', `once: ${cmd.state}${cmd.error ? ` ${cmd.error.code}` : ''}; stages: ${[...new Set(stages.filter((st) => /attempt|binding/.test(st)))].join(' / ')}`);
  if (cmd.state === 'preview-ready') {
    const t = cmd.reviewTarget;
    sc.check(t.freshness[0].proof.inputs.media.some((m) => m.sha256 === shaA), `target ${t.targetId}: its proof names A`);
    sc.set('targetOnce', t.targetId);
  }
  // (ii) B is served on EVERY read: the update must fail; no target is made.
  const always = s.sourceProxy.rule({ match: (url) => url.split('?')[0] === filePath, method: 'GET', action: 'replace', body: bytesB });
  const upd2 = await nodeTabUpdate(page, 18);
  const cmd2 = await engineDone(upd2.id);
  s.sourceProxy.remove(always);
  sc.check(cmd2.state === 'failed' && cmd2.error?.code === 'SOURCE_CHANGED_DURING_UPDATE' && !cmd2.reviewTarget, `always: ${cmd2.state} ${cmd2.error?.code} (B served ${always.hits}×), no target`);
  await go(page, '/node/18/foliwake');
  sc.check(/changed in Drupal while the preview was being updated/.test(await textOf(page, 'main')), 'Drupal shows the recovery text');
  await checkNoB(sc, [pageIdOf(`${G.uuid}:en`), pageIdOf(`${G.uuid}:es`)]);
  sc.set('commands', `${upd.id} ${cmd.state}; ${upd2.id} ${cmd2.state}`);
  sc.set('shaA', shaA);
  sc.set('shaB', shaB);
  sc.set('screenshot', await shot(page, 's4a-source-changed-during-update'));
});

await scenario('S4b', 'Real in-place overwrite A→B→A of the image file in the container during an Update', async (sc) => {
  const H = await article(13, 'en');
  const bytesA = await readContainerFile(H.file_path);
  const bytesB = flip(bytesA);
  const shaA = sha256(bytesA);
  const shaB = sha256(bytesB);
  const filePath = new URL(H.file_url, DRUPAL).pathname;
  const overwritten = [];
  const rule = s.sourceProxy.rule({
    match: (url) => url.split('?')[0] === filePath,
    method: 'GET',
    action: 'pass',
    times: 1,
    before: async () => {
      await writeContainerFile(H.file_path, bytesB);
      overwritten.push(`B ${sha256(await readContainerFile(H.file_path)).slice(0, 12)}`);
    },
    after: async () => {
      await writeContainerFile(H.file_path, bytesA);
      overwritten.push(`A ${sha256(await readContainerFile(H.file_path)).slice(0, 12)}`);
    },
  });
  const upd = await nodeTabUpdate(admin.page, 13);
  const cmd = await engineDone(upd.id);
  sc.check(rule.hits === 1 && overwritten.join(',') === `B ${shaB.slice(0, 12)},A ${shaA.slice(0, 12)}`, `the file was overwritten in place during the read: ${overwritten.join(' → ')}`);
  sc.check(sha256(await readContainerFile(H.file_path)) === shaA, 'the container file is A again');
  const stages = [...new Set(cmd.events.map((e) => e.stage).filter((st) => st && /attempt/.test(st)))];
  sc.check(cmd.state === 'preview-ready' ? stages.length >= 2 : cmd.error?.code === 'SOURCE_CHANGED_DURING_UPDATE', `${upd.id}: ${cmd.state}${cmd.error ? ` ${cmd.error.code}` : ''} (${stages.join(' / ')})`);
  await checkNoB(sc, [pageIdOf(`${H.uuid}:en`), pageIdOf(`${H.uuid}:es`)]);
  sc.set('command', upd.id);
});

let TJ = null;
await scenario('S6a', 'Lost Drupal → engine answer: Drupal reconciles with the same key; exactly one engine command (GET never resends)', async (sc) => {
  const page = admin.page;
  // The engine runs the request; its answer arrives after Drupal's 5 s bound (lost for Drupal).
  const drop = s.engineProxy.rule({ match: (url) => url.endsWith('/commands'), method: 'POST', action: 'late-answer', delayMs: 7000, times: 1 });
  const upd = await nodeTabUpdate(page, 14);
  sc.check(drop.hits === 1 && /Foliwake could not be reached/.test(upd.text), `the engine ran the request, its answer came after Drupal's 5 s timeout; Drupal (${upd.ms} ms): "Foliwake could not be reached…"`);
  const [row] = await localRows({ kind: 'update-preview', limit: 1 });
  sc.check(row.state === 'dispatch-unknown' && !row.command_id, `local row ${row.id}: ${row.state}, key ${row.idempotency_key}`);
  const ran = s.engineCommands('idempotency_key = ?', row.idempotency_key);
  sc.check(ran.length === 1, `the engine stored exactly one command for that key (${ran[0]?.command_id})`);
  // GET-only views must not resend (module fix): node tab, polled status JSON.
  const mark = s.engineProxy.log.length;
  await go(page, '/node/14/foliwake');
  const statusUrl = await page.evaluate(() => window.drupalSettings?.foliwake?.statusUrl);
  for (let i = 0; i < 3; i++) await page.evaluate(async (u) => (await fetch(u, { headers: { Accept: 'application/json' } })).status, statusUrl);
  await go(page, '/node/14/foliwake');
  const posts = s.engineProxy.since(mark).filter((e) => e.method === 'POST');
  const rowAfterGets = await localRowByKey(row.idempotency_key);
  sc.check(posts.length === 0 && Number(rowAfterGets.attempts) === Number(row.attempts) && rowAfterGets.state === 'dispatch-unknown', `GET views (node tab ×2, status JSON ×3) sent no POST (attempts ${rowAfterGets.attempts})`);
  sc.check(await page.isVisible(button('Retry now')), 'the node tab offers "Retry now" (a POST form)');
  sc.set('screenshotRetry', await shot(page, 's6a-retry-now'));
  const mark2 = s.engineProxy.log.length;
  await submit(page, button('Retry now'));
  const resend = s.engineProxy.since(mark2).filter((e) => e.method === 'POST' && e.url.endsWith('/commands'));
  sc.check(resend.length === 1 && resend[0].status === 200, `Retry now: one POST /commands answered ${resend[0]?.status} (replayed)`);
  const rowAfter = await localRowByKey(row.idempotency_key);
  sc.check(rowAfter.command_id === ran[0].command_id, `local row now names ${rowAfter.command_id}`);
  sc.check(s.engineCommands('idempotency_key = ?', row.idempotency_key).length === 1, 'still exactly one engine command for the key');
  const cmd = await engineDone(ran[0].command_id);
  TJ = cmd.reviewTarget;
  sc.check(cmd.state === 'preview-ready', `${cmd.commandId}: ${cmd.state} → ${TJ?.targetId}`);
  sc.set('key', row.idempotency_key);
  sc.set('command', ran[0].command_id);
  sc.set('target', TJ?.targetId);
});

const G7 = await article(14, 'en');
let liveJBefore = null;
await scenario('S6c', 'Freshness unreachable → CANNOT_VERIFY; a retry against the same pins succeeds', async (sc) => {
  if (!TJ) throw new Error('no target from S6a');
  const page = admin.page;
  const refBefore = await s.liveRef();
  const refuse = s.freshProxy.rule({ match: () => true, action: 'refuse' });
  await confirmAndPublish(page, TJ.targetId);
  const text = await statusUntil(page, /failed|refused|stopped|Published(?!;)/);
  s.freshProxy.remove(refuse);
  const sub = await submissionOf(page);
  const confirmCmd = await s.command(sub.confirmRow.command_id);
  const publishCmd = await s.command(sub.publishRow.command_id);
  sc.check(confirmCmd.error?.code === 'CANNOT_VERIFY' && publishCmd.error?.code === 'CANNOT_VERIFY', `confirm ${confirmCmd.commandId} and publish ${publishCmd.commandId}: CANNOT_VERIFY (${refuse.hits} freshness request(s) refused)`);
  sc.check(/CANNOT_VERIFY/.test(text) && /cannot verify/i.test(text), 'Drupal shows "cannot verify … the reviewed version is kept"');
  sc.check((await s.liveRef()).site_release === refBefore.site_release, 'live unchanged');
  sc.set('screenshot', await shot(page, 's6c-cannot-verify'));
  sc.set('failedConfirm', confirmCmd.commandId);
  // The retry (same target = same pins) is the publication of S7, made while the purge fails.
  sc.retry = true;
});
const s6c = results.find((r) => r.id === 'S6c');

await scenario('S7', 'Purge unavailable during the publish: "Published; cache refresh pending", recovery, delayed final purge', async (sc) => {
  if (!TJ) throw new Error('no target from S6a');
  const page = admin.page;
  const livePath = pathOf(`${G7.uuid}:en`);
  await liveMain(livePath);
  liveJBefore = await liveMain(livePath);
  sc.check(liveJBefore.cache === 'HIT', `the old page is cached in Varnish (x-cache ${liveJBefore.cache})`);
  s.purgeProxy.refuse = true;
  const { ms } = await confirmAndPublish(page, TJ.targetId);
  const pending = await statusUntil(page, /Published; cache refresh pending|failed|refused|stopped/);
  sc.check(/Published; cache refresh pending/.test(pending) && !/nothing was published|Nothing was published/.test(pending), `Drupal (submitted in ${ms} ms): "Published; cache refresh pending", never "nothing published"`);
  sc.set('screenshotPending', await shot(page, 's7-cache-refresh-pending'));
  const sub = await submissionOf(page);
  const publishId = sub.publishRow.command_id;
  let publishCmd = await s.command(publishId);
  const confirmCmd = await s.command(sub.confirmRow.command_id);
  s6c?.check(confirmCmd.state === 'succeeded' && publishCmd.targetId === TJ.targetId, `retry against the same pins (${TJ.targetId}): confirm ${confirmCmd.commandId} succeeded, publish ${publishId} committed`);
  if (s6c) s6c.set('retryPublish', publishId);
  sc.check(publishCmd.state === 'committed-refresh-pending' && publishCmd.liveRelease, `engine: ${publishCmd.state}, live ${publishCmd.liveRelease}, refresh ${JSON.stringify(publishCmd.refresh)}`);
  const stale = await liveMain(livePath);
  sc.check(stale.sha === liveJBefore.sha, `while the purge fails Varnish still serves the old bytes (${stale.cache})`);
  await sleep(s.settleDelayMs + 5000);
  await page.reload({ waitUntil: 'domcontentloaded' });
  const still = await textOf(page, 'main');
  sc.check(/Published; cache refresh pending/.test(still) && !/nothing was published/i.test(still), `after ${(s.settleDelayMs + 5000) / 1000} s of failing purges: still "Published; cache refresh pending" (${s.purgeProxy.refused} purge connection(s) refused)`);
  const restoredAt = Date.now();
  s.purgeProxy.refuse = false;
  const done = await statusUntil(page, /Published(?!;)/, 240_000);
  sc.check(/Published(?!;)/.test(done), `Drupal: "Published" ${Math.round((Date.now() - restoredAt) / 1000)} s after the purge came back`);
  publishCmd = await s.command(publishId);
  sc.check(publishCmd.state === 'succeeded' && publishCmd.refresh?.state === 'done', `engine: ${publishCmd.state}, refresh ${publishCmd.refresh?.state}`);
  const db = s.publisherDb();
  let purges;
  let invalidations;
  let committedAt;
  try {
    const intent = s.engineCommands('command_id = ?', publishId)[0]?.intent_id;
    purges = db.prepare('SELECT phase, at FROM purge_log WHERE operation_id = ? ORDER BY id').all(intent);
    invalidations = db.prepare('SELECT phase, state, attempts FROM invalidations WHERE operation_id = ? ORDER BY id').all(intent);
    committedAt = db.prepare("SELECT at FROM history WHERE operation_id = ? AND state IN ('committed','invalidation_pending') ORDER BY id LIMIT 1").get(intent)?.at;
    sc.set('operation', intent);
  } finally {
    db.close();
  }
  const final = purges.find((p) => p.phase === 'final');
  const delay = final && committedAt ? Date.parse(final.at) - Date.parse(committedAt) : null;
  // The immediate purge is skipped once the (later, required) final purge is acknowledged.
  sc.check(final && delay >= s.settleDelayMs, `purge log: ${purges.map((p) => p.phase).join(', ')} (${invalidations.map((r) => `${r.phase} ${r.state} after ${r.attempts} attempt(s)`).join('; ')}); final purge ${delay} ms after the commit (settle delay ${s.settleDelayMs} ms, not shortened)`);
  const fresh = await liveMain(livePath);
  sc.check(fresh.sha === TJ.pages[0].bodySha256, `Varnish now serves the target bytes (<main> ${fresh.sha})`);
  sc.set('publish', publishId);
  sc.set('screenshot', await shot(page, 's7-published'));
});

let TK = null;
await scenario('S6b', 'Kill the integration server mid-publish (after the intent association, before / after the CAS); restart', async (sc) => {
  const page = admin.page;
  const K = await article(17, 'en');
  const upd = await nodeTabUpdate(page, 17);
  const cmd = await engineDone(upd.id);
  TK = cmd.reviewTarget;
  sc.check(cmd.state === 'preview-ready', `target ${TK?.targetId}`);
  const livePath = pathOf(`${K.uuid}:en`);
  for (const crash of ['before-cas', 'after-cas']) {
    const opsBefore = (() => {
      const db = s.publisherDb();
      try {
        return db.prepare("SELECT operation_id FROM operations WHERE kind = 'content_publish'").all().map((r) => r.operation_id);
      } finally {
        db.close();
      }
    })();
    const refBefore = await s.liveRef();
    await s.stopEngine();
    const child = await s.startEngine({ crash });
    await confirmAndPublish(page, TK.targetId);
    const exit = await Promise.race([child.exited, sleep(120_000).then(() => null)]);
    sc.check(exit?.signal === 'SIGKILL', `${crash}: the integration server was killed (${exit?.signal})`);
    const sub = await submissionOf(page);
    const publishRow = s.engineCommands('command_id = ?', sub.publishRow.command_id)[0];
    sc.check(publishRow?.intent_id, `${crash}: command ${publishRow?.command_id} state ${publishRow?.state}, associated intent ${publishRow?.intent_id}`);
    const refMid = await s.liveRef();
    sc.check(crash === 'before-cas' ? refMid.site_release === refBefore.site_release : refMid.generation === refBefore.generation + 1, `${crash}: live ${crash === 'before-cas' ? 'not changed' : 'committed'} at the kill (${refMid.site_release})`);
    const view = await go(page, page.url());
    sc.check(view.status === 200, `${crash}: the Drupal status page answers while the engine is down (${view.ms} ms)`);
    await s.startEngine();
    const final = await engineDone(publishRow.command_id, 240_000);
    const ops = (() => {
      const db = s.publisherDb();
      try {
        return db.prepare("SELECT operation_id, state FROM operations WHERE kind = 'content_publish'").all().filter((r) => !opsBefore.includes(r.operation_id));
      } finally {
        db.close();
      }
    })();
    sc.check(ops.length === 1 && ops[0].operation_id === publishRow.intent_id, `${crash}: exactly one publisher operation (${ops.map((o) => `${o.operation_id} ${o.state}`).join(', ')})`);
    const refAfter = await s.liveRef();
    const live = await liveMain(livePath);
    if (final.state === 'succeeded') {
      sc.check(refAfter.generation === refBefore.generation + 1 && live.sha === TK.pages[0].bodySha256, `${crash}: ${final.state}; live has the target bytes (${live.sha.slice(0, 16)}…)`);
    } else {
      sc.check(['failed', 'precommit-rejected'].includes(final.state) && refAfter.site_release === refBefore.site_release, `${crash}: ${final.state} ${final.error?.code} — nothing published, live unchanged`);
    }
    const text = await statusUntil(page, /Published(?!;)|failed|refused|stopped/);
    sc.check(final.state === 'succeeded' ? /Published(?!;)/.test(text) : /nothing was published/i.test(text), `${crash}: Drupal shows "${/(Published(?!;)|Publishing[^—.]*)/.exec(text)?.[0]}"`);
    sc.set(crash, `${publishRow.command_id} → ${final.state}${final.error ? ` ${final.error.code}` : ''}, op ${publishRow.intent_id}`);
  }
  sc.set('target', TK?.targetId);
});

await scenario('S8', 'No mutual waiting with ONE PHP worker: timings, concurrent confirmations, bounded timeouts', async (sc) => {
  const calls = engineCalls().filter((e) => e.ms !== null && e.action === 'pass');
  const sorted = calls.map((e) => e.ms).sort((a, b) => a - b);
  const p95 = sorted[Math.floor(sorted.length * 0.95)] ?? null;
  sc.check(sorted.length > 0 && sorted[sorted.length - 1] < 2000, `${sorted.length} Drupal → engine calls so far: median ${sorted[Math.floor(sorted.length / 2)]} ms, p95 ${p95} ms, max ${sorted[sorted.length - 1]} ms`);
  sc.set('engineCalls', `n=${sorted.length} p95=${p95}ms max=${sorted[sorted.length - 1]}ms`);
  const workers = (await run('docker', ['exec', drupalContainer(), 'printenv', 'PHP_CLI_SERVER_WORKERS'])).stdout.trim();
  sc.check(workers === '1', `PHP_CLI_SERVER_WORKERS=${workers}`);
  // Concurrent confirmations: tab 3 renders the confirmation of TK while it is current; then M's
  // update supersedes it; tabs 1 (admin) and 2 (editor2) confirm M's target. All three submit at once.
  const tab3 = await admin.context.newPage();
  await go(tab3, `/admin/content/website/publish/${TK.targetId}`);
  await tab3.check('input[name="acknowledge"]');
  const M = await article(18, 'en');
  await go(admin.page, `/node/18/edit`);
  await admin.page.fill('#edit-title-0-value', `${M.title} [concurrent]`);
  await submit(admin.page, button('Save and update preview'));
  const mCmd = await engineDone(cmdIdIn(await textOf(admin.page, 'body')));
  const TM = mCmd.reviewTarget;
  sc.check(mCmd.state === 'preview-ready', `target M ${TM?.targetId} (target K ${TK.targetId} is now superseded)`);
  const tab1 = await admin.context.newPage();
  const tab2 = editor2.page;
  for (const tab of [tab1, tab2]) {
    await go(tab, `/admin/content/website/publish/${TM.targetId}`);
    await tab.check('input[name="acknowledge"]');
  }
  const t0 = Date.now();
  const timed = (tab) => submit(tab, button('Publish to website')).then((ms) => ({ ms, url: tab.url() }), (e) => ({ ms: Date.now() - t0, error: e.message }));
  const [r1, r2, r3] = await Promise.all([timed(tab1), timed(tab2), timed(tab3)]);
  sc.check([r1, r2, r3].every((r) => !r.error && r.ms < 15_000), `three concurrent submissions answered in ${r1.ms} / ${r2.ms} / ${r3.ms} ms (one PHP worker, no hang)`);
  const outcome = async (tab, label) => {
    if (!/\/command\/\d+/.test(tab.url())) return { label, refused: await textOf(tab, 'main') };
    const text = await statusUntil(tab, /Published(?!;)|Already published|failed|refused|stopped/);
    const sub = await submissionOf(tab);
    const pc = await s.command(sub.publishRow.command_id);
    return { label, text, publish: pc };
  };
  const o1 = await outcome(tab1, 'admin tab M');
  const o2 = await outcome(tab2, 'editor2 M');
  const o3 = await outcome(tab3, 'admin tab K');
  for (const o of [o1, o2]) {
    sc.check(o.publish?.state === 'succeeded', `${o.label}: ${o.publish?.commandId} ${o.publish?.state} (${o.publish?.outcome}) live ${o.publish?.liveRelease}`);
  }
  sc.check(o1.publish && o2.publish && o1.publish.commandId !== o2.publish.commandId, 'two authors → two separate commands, each with its own status');
  sc.check(o3.refused && /The preview changed since the version you reviewed/.test(o3.refused), `superseded target K: refused by Drupal ("The preview changed since the version you reviewed…")`);
  const live = await liveMain(TM.pages[0].path);
  sc.check(live.sha === TM.pages[0].bodySha256, 'live has the target M bytes');
  sc.set('concurrent', `${o1.publish?.commandId} ${o1.publish?.state}; ${o2.publish?.commandId} ${o2.publish?.state}; K refused`);
  sc.set('screenshotConcurrent', await shot(tab2, 's8-editor2-published'));
  await tab1.close();
  await tab3.close();
  // Bounded timeouts: engine hanging (accepts, never answers) and engine refusing connections.
  const page = admin.page;
  const hang = s.engineProxy.rule({ match: () => true, action: 'hang' });
  const web = await go(page, '/admin/content/website');
  const webText = await textOf(page, 'main');
  sc.check(web.ms < 8000 && /Foliwake status unavailable/.test(webText), `engine hanging: /admin/content/website answered in ${web.ms} ms with "Foliwake status unavailable…"`);
  const tab = await go(page, '/node/11/foliwake');
  sc.check(tab.ms < 8000 && /Foliwake status unavailable/.test(await textOf(page, 'main')), `engine hanging: node tab answered in ${tab.ms} ms`);
  const postStart = Date.now();
  await submit(page, button('Update preview'));
  const postMs = Date.now() - postStart;
  sc.check(postMs < 16_000 && /Foliwake could not be reached/.test(await textOf(page, 'body')), `engine hanging: Update preview POST + status page answered in ${postMs} ms (each call ≤ 5 s): "Foliwake could not be reached…"`);
  s.engineProxy.remove(hang);
  s.engineProxy.releaseHung();
  const refuse = s.engineProxy.rule({ match: () => true, action: 'refuse' });
  const web2 = await go(page, '/admin/content/website');
  sc.check(web2.ms < 5000 && /Foliwake status unavailable/.test(await textOf(page, 'main')), `engine refusing connections: answered in ${web2.ms} ms with a clear message`);
  sc.set('screenshotDown', await shot(page, 's8-engine-down'));
  s.engineProxy.remove(refuse);
  sc.set('timeouts', `hang: website ${web.ms} ms, tab ${tab.ms} ms, POST ${postMs} ms; refused: ${web2.ms} ms`);
  // The request that never reached the engine is resent by cron with the same key.
  const [row] = await localRows({ kind: 'update-preview', limit: 1 });
  await cron();
  const after = await localRowByKey(row.idempotency_key);
  sc.check(row.state === 'dispatch-unknown' && after.command_id && s.engineCommands('idempotency_key = ?', row.idempotency_key).length === 1, `cron resent the unconfirmed request ${row.idempotency_key} once → ${after.command_id}`);
  if (after.command_id) await engineDone(after.command_id);
});

await scenario('S2b', 'The review route keeps serving the old target after the shared preview advanced', async (sc) => {
  const preview = JSON.parse((await s.store.get('refs/preview.json')).body.toString('utf8'));
  sc.check(preview.site_release !== firstReview.previewRelease, `shared preview advanced: ${firstReview.previewRelease} → ${preview.site_release}`);
  const res = await s.reviewFetch(firstReview.pathname);
  const main = mainBytes(Buffer.from(await res.arrayBuffer()));
  sc.check(res.status === 200 && res.headers.get('x-review-target') === TA.targetId && res.headers.get('x-preview-release') === firstReview.previewRelease, `${firstReview.pathname} still serves ${TA.targetId} / ${res.headers.get('x-preview-release')}`);
  sc.check(sha256(main) === firstReview.sha && res.headers.get('x-review-body-sha256') === firstReview.sha, `same <main> bytes ${firstReview.sha}`);
});

await scenario('M1', 'Module: GET status views never resend (module unit check in the container) + no POST from GET in the demo', async (sc) => {
  for (const line of moduleCheck.split('\n').filter((l) => /^(PASS|FAIL)/.test(l))) sc.check(line.startsWith('PASS'), line.replace(/^(PASS|FAIL) /, ''));
  const s6a = results.find((r) => r.id === 'S6a');
  const get = s6a?.checks.find((c) => /GET views/.test(c.label));
  sc.check(get?.ok, 'demo: S6a GET views sent no POST');
});

// ------------------------------------------------------------------ re-confirm and live changed by another path (§11)

const { runCommand } = await import(`${REPO}/dist/cli/commands.js`);
/** The CLI (another path, outside the integration): `foliwake rollback <sr>` against the same site. */
async function cliRollback(siteRelease) {
  const quiet = console.log;
  console.log = () => {};
  try {
    return await runCommand({ name: 'rollback', args: [siteRelease], options: { config: s.projectFile, site: 'a', json: true } });
  } finally {
    console.log = quiet;
  }
}
const publisherOps = () => {
  const db = s.publisherDb();
  try {
    return db.prepare('SELECT count(*) AS n FROM operations').get().n;
  } finally {
    db.close();
  }
};
/** Waits until no purge connection was made for `quietMs` (earlier delayed final purges are done). */
async function purgesQuiet(quietMs = 4000) {
  let last = s.purgeProxy.connections;
  let since = Date.now();
  await waitUntil('purges to go quiet', async () => {
    if (s.purgeProxy.connections !== last) {
      last = s.purgeProxy.connections;
      since = Date.now();
    }
    return Date.now() - since >= quietMs;
  }, { timeoutMs: 60_000, intervalMs: 250 });
}

await scenario('S9', 'Two tabs on one target: the second is a no-op (already published; no release, no CAS, no purge); live changed by the CLI → LIVE_CHANGED, never undone', async (sc) => {
  const nid = 16;
  const N = await article(nid, 'en');
  const livePath = pathOf(`${N.uuid}:en`);
  await saveArticle(nid, 'en', { title: `${N.title} [two tabs]` });
  const upd = await nodeTabUpdate(admin.page, nid);
  const T = (await engineDone(upd.id)).reviewTarget;
  sc.check(T?.targetId, `target ${T?.targetId} (${livePath})`);
  // Two tabs render the confirmation of the same target, both acknowledged.
  const tab1 = await admin.context.newPage();
  const tab2 = await admin.context.newPage();
  for (const tab of [tab1, tab2]) {
    await go(tab, `/admin/content/website/publish/${T.targetId}`);
    await tab.check('input[name="acknowledge"]');
  }
  const liveBeforeTab1 = await s.liveRef();
  await submit(tab1, button('Publish to website'));
  const t1 = await statusUntil(tab1, /Published(?!;)|Already published|failed|refused|stopped/);
  const p1 = await s.command((await submissionOf(tab1)).publishRow.command_id);
  sc.check(/Published(?!;)/.test(t1) && p1.outcome === 'published', `tab 1: "Published" (${p1.commandId} outcome ${p1.outcome})`);
  const liveAfterTab1 = await s.liveRef();
  await purgesQuiet();
  const purgesBefore = s.purgeProxy.connections;
  const opsBefore = publisherOps();
  await submit(tab2, button('Publish to website'));
  const t2 = await statusUntil(tab2, /Published(?!;)|Already published|failed|refused|stopped/);
  const sub2 = await submissionOf(tab2);
  const c2 = await s.command(sub2.confirmRow.command_id);
  const p2 = await s.command(sub2.publishRow.command_id);
  await sleep(4000); // any purge of a (wrong) commit would show up here
  const liveAfterTab2 = await s.liveRef();
  sc.check(/Already published — this exact version is live; nothing changed/.test(t2), 'tab 2: Drupal shows "Already published — this exact version is live; nothing changed"');
  sc.check(c2.state === 'succeeded' && p2.state === 'succeeded' && p2.outcome === 'already-published' && p2.liveRelease === liveAfterTab1.site_release && p2.error === null, `tab 2: confirm ${c2.commandId} ${c2.state}; publish ${p2.commandId} ${p2.state}, outcome ${p2.outcome}, live release ${p2.liveRelease}`);
  sc.check(liveAfterTab2.site_release === liveAfterTab1.site_release && liveAfterTab2.generation === liveAfterTab1.generation, `no new live release: ${liveAfterTab2.site_release} generation ${liveAfterTab2.generation} (unchanged)`);
  sc.check(publisherOps() === opsBefore, `no publisher operation (no CAS): ${opsBefore} → ${publisherOps()}`);
  sc.check(s.purgeProxy.connections === purgesBefore && p2.refresh === null, `zero purge (BAN) connections at the purge proxy during and 4 s after tab 2 (${purgesBefore} → ${s.purgeProxy.connections}); no cache refresh`);
  const live = await liveMain(livePath);
  sc.check(live.sha === T.pages[0].bodySha256, `Varnish still serves the target bytes (${live.sha})`);
  sc.set('twoTabs', `${p1.commandId} published; ${p2.commandId} already-published (live ${p2.liveRelease}, generation ${liveAfterTab2.generation})`);
  sc.set('screenshotNoop', await shot(tab2, 's9-already-published'));

  // Live changed by another path INSIDE the publication (after its start check, before the publisher
  // reads live): the precommit check refuses it. The CLI rolls live back while Drupal's publish waits
  // on its first freshness read.
  await saveArticle(nid, 'en', { title: `${N.title} [after the CLI change]` });
  const upd3 = await nodeTabUpdate(admin.page, nid);
  const T3 = (await engineDone(upd3.id)).reviewTarget;
  let reads = 0;
  let rolledTo = null;
  const freshPath = `/foliwake/v1/freshness/${N.uuid}/en`;
  const hook = s.freshProxy.rule({
    match: (url) => url === freshPath,
    action: 'pass',
    before: async () => {
      reads += 1;
      if (reads === 2) { // 1 = the confirmation, 2 = the publication's start gate
        sc.check((await cliRollback(liveBeforeTab1.site_release)) === 0, `CLI: foliwake rollback ${liveBeforeTab1.site_release} (inside the publication)`);
        rolledTo = await s.liveRef();
      }
    },
  });
  await confirmAndPublish(admin.page, T3.targetId);
  const t3 = await statusUntil(admin.page, /Published(?!;)|Already published|failed|refused|stopped/);
  s.freshProxy.remove(hook);
  const p3 = await s.command((await submissionOf(admin.page)).publishRow.command_id);
  sc.check(p3.state === 'precommit-rejected' && p3.error?.code === 'LIVE_CHANGED' && p3.error.message.includes(livePath), `precommit: ${p3.commandId} ${p3.state} ${p3.error?.code} naming ${livePath}`);
  sc.check(/LIVE_CHANGED/.test(t3) && /live website changed since you confirmed/.test(t3) && t3.includes(livePath), 'Drupal names the page and explains: the live website changed, nothing was published, the change was not undone');
  const afterPrecommit = await s.liveRef();
  sc.check(rolledTo && afterPrecommit.site_release === rolledTo.site_release && afterPrecommit.generation === rolledTo.generation, `live is exactly what the CLI made (${afterPrecommit.site_release}, generation ${afterPrecommit.generation}): the rollback was not undone`);
  sc.set('screenshotPrecommit', await shot(admin.page, 's9-live-changed-precommit'));

  // Live changed by another path BETWEEN the confirmation and the publication: refused at publish start.
  // Drupal's form sends confirm + publish back to back and its single PHP worker also answers the
  // freshness reads, so the gap is made on the engine API, exactly as the Drupal backend calls it
  // (signed actor of the Drupal admin, uid 1): confirm, wait for the record, CLI rollback, publish.
  await saveArticle(nid, 'en', { title: `${N.title} [between confirm and publish]` });
  const upd4 = await nodeTabUpdate(admin.page, nid);
  const T4 = (await engineDone(upd4.id)).reviewTarget;
  const { signAssertion } = await import(`${REPO}/dist/integration/assertion.js`);
  const pages = [{ uuid: N.uuid, lang: 'en' }];
  const actor = (kind) => {
    const iat = Math.floor(Date.now() / 1000);
    return { uid: '1', name: 'admin', iat, assertion: signAssertion(s.serviceToken, 'umami', kind, '1', pages, iat, []) };
  };
  const posted = await s.api('POST', `/reviews/${T4.targetId}/confirm`, { idempotencyKey: `s9-confirm-${randomBytes(4).toString('hex')}`, actor: actor('confirm') });
  const confirmed = await engineDone(posted.json?.commandId);
  sc.check(confirmed.state === 'succeeded' && confirmed.reviewRecord?.live?.pages, `confirmation ${confirmed.commandId} succeeded; its record holds the live state at confirmation`);
  sc.check((await cliRollback(liveAfterTab1.site_release)) === 0, `CLI: foliwake rollback ${liveAfterTab1.site_release} (between confirm and publish)`);
  const rolled = await s.liveRef();
  const pub = await s.api('POST', '/commands', { kind: 'publish-reviewed', idempotencyKey: `s9-publish-${randomBytes(4).toString('hex')}`, actor: actor('publish-reviewed'), pages, reviewRecord: confirmed.reviewRecord.recordId });
  const p4 = await engineDone(pub.json?.commandId);
  sc.check(p4.state === 'failed' && p4.error?.code === 'LIVE_CHANGED' && p4.error.message.includes(livePath), `publish start: ${p4.commandId} ${p4.state} ${p4.error?.code}: ${p4.error?.message?.slice(0, 160)}`);
  const end = await s.liveRef();
  sc.check(end.site_release === rolled.site_release && end.generation === rolled.generation, `live unchanged after the refusal (${end.site_release})`);
  const finalLive = await liveMain(livePath);
  sc.check(finalLive.sha === T.pages[0].bodySha256, 'Varnish serves what the CLI rolled back to (the tab-1 version), not the refused review');
  sc.set('liveChanged', `precommit ${p3.commandId}; start ${p4.commandId}`);
  await tab1.close();
  await tab2.close();
});

await scenario('S10', 'Saves WITHOUT a new revision during the read (real in-place saves in Drupal): A→B→A is never kept; A→B that stays is previewed as B', async (sc) => {
  // Node 12: published (S5d retitled it with a new published revision); node 15 is archived by S5c.
  const nid = 12;
  const N = await article(nid, 'en');
  // A fresh tab per Update: a node tab page polls and reloads itself while a command runs, which
  // would interrupt the next navigation of the same tab.
  const tabUpdate = async () => {
    const tab = await admin.context.newPage();
    try {
      return await nodeTabUpdate(tab, nid);
    } finally {
      await tab.close();
    }
  };
  sc.check(N.status && N.vid === N.latest, `node ${nid}: published revision ${N.vid}, no pending draft`);
  const apiPath = (url) => url.split('?')[0];
  const isRead = (url) => !url.startsWith('/es/') && apiPath(url).endsWith(`/node/article/${N.uuid}`);
  const original = N.title;
  const B = `${original} [in place B]`;
  // (ii) A→B→A: the connector's read of this article is preceded by an in-place save of title B and
  // followed by an in-place save back to A (same vid, same `changed`): P1 = P2 = A.
  const saves = [];
  const aba = s.sourceProxy.rule({
    match: isRead,
    method: 'GET',
    action: 'pass',
    times: 1,
    before: async () => saves.push(await saveInPlace(nid, 'en', { title: B })),
    after: async () => saves.push(await saveInPlace(nid, 'en', { title: original })),
  });
  const upd = await tabUpdate();
  const cmd = await engineDone(upd.id);
  sc.check(aba.hits === 1 && saves.length === 2 && saves.every((x) => x.vid === N.vid && x.latest === N.vid) && saves[0].changed === saves[1].changed, `in-place saves during the read: ${saves.map((x) => `"${x.title}" vid ${x.vid} changed ${x.changed}`).join(' → ')} (no new revision)`);
  const stages = [...new Set(cmd.events.map((e) => e.stage).filter((st) => st && /attempt/.test(st)))];
  const html = cmd.reviewTarget ? (await (await s.reviewFetch(`/review/${cmd.reviewTarget.targetId}${cmd.reviewTarget.pages[0].path}`)).text()) : '';
  sc.check(cmd.state === 'preview-ready' ? stages.length >= 2 && !html.includes('[in place B]') : cmd.error?.code === 'SOURCE_CHANGED_DURING_UPDATE', `${upd.id}: ${cmd.state}${cmd.error ? ` ${cmd.error.code}` : ''} (${stages.join(' / ')}); the B read was refused${cmd.reviewTarget ? `, target ${cmd.reviewTarget.targetId} holds A` : ''}`);
  const allTargets = await targetsWithPage(pageIdOf(`${N.uuid}:en`));
  let holdsB = 0;
  for (const t of allTargets) {
    const res = await s.reviewFetch(`/review/${t.targetId}${pathOf(`${N.uuid}:en`)}`);
    if ((await res.text()).includes('[in place B]')) holdsB += 1;
  }
  sc.check(holdsB === 0, `no review target holds the B title (${allTargets.length} target(s) with the page checked)`);
  // (i) A→B during the read, and it stays B: Drupal's proof follows (P2 = B) → retried, previewed as B under the B proof.
  const body = `<p>In place body ${randomBytes(3).toString('hex')}.</p>`;
  const stays = s.sourceProxy.rule({ match: isRead, method: 'GET', action: 'pass', times: 1, before: async () => saves.push(await saveInPlace(nid, 'en', { field_body: { value: body, format: 'basic_html' } })) });
  const upd2 = await tabUpdate();
  const cmd2 = await engineDone(upd2.id);
  const proof = cmd2.reviewTarget?.freshness[0]?.proof;
  const html2 = cmd2.reviewTarget ? (await (await s.reviewFetch(`/review/${cmd2.reviewTarget.targetId}${cmd2.reviewTarget.pages[0].path}`)).text()) : '';
  sc.check(stays.hits === 1 && cmd2.state === 'preview-ready' && proof?.inputs?.v === 2 && proof.inputs.node.body_sha256 === sha256(Buffer.from(body, 'utf8')) && html2.includes(body.replace(/<\/?p>/g, '')), `${upd2.id}: ${cmd2.state}; target ${cmd2.reviewTarget?.targetId} holds B under a proof whose body_sha256 is the B body (inputs v${proof?.inputs?.v})`);
  sc.set('commands', `${upd.id} ${cmd.state} (${stages.join(' / ')}); ${upd2.id} ${cmd2.state}`);
});

await scenario('S4c', 'Two files exchange bytes during the read (proxy serves the lead and the embedded file swapped once; Drupal reports each file\'s own bytes) → the swapped read is never kept', async (sc) => {
  const nid = 13;
  const added = await addEmbeddedCopy(nid, 'en'); // a second image: an embedded copy of the lead file
  const bytesA = await readContainerFile(added.lead_path);
  const bytesB = flip(bytesA); // same size, other bytes: the two files now differ
  await writeContainerFile(added.file_path, bytesB);
  const shaA = sha256(bytesA);
  const shaB = sha256(bytesB);
  sc.check(bytesA.length === bytesB.length && shaA !== shaB, `lead ${added.lead_url} ${shaA.slice(0, 12)}… / embed ${added.file_url} ${shaB.slice(0, 12)}… (same size ${bytesA.length})`);
  const tabUpdate = async () => {
    const tab = await admin.context.newPage();
    try {
      return await nodeTabUpdate(tab, nid);
    } finally {
      await tab.close();
    }
  };
  const consistent = await engineDone((await tabUpdate()).id);
  const media = consistent.reviewTarget?.freshness[0]?.proof?.inputs?.media ?? [];
  sc.check(consistent.state === 'preview-ready' && media.length === 2 && media.some((m) => m.role === 'lead' && m.sha256 === shaA) && media.some((m) => m.role === 'embedded' && m.sha256 === shaB), `consistent update ${consistent.commandId}: target ${consistent.reviewTarget?.targetId}, proof lead ${shaA.slice(0, 12)}…, embed ${shaB.slice(0, 12)}…`);
  const expected = consistent.reviewTarget.pages[0].bodySha256;
  // One read of each file is answered with the OTHER file's bytes (an exchange during the read);
  // afterwards both are served as they are (restored before the proof read, which hashes on disk).
  const leadPath = new URL(added.lead_url, DRUPAL).pathname;
  const embedPath = new URL(added.file_url, DRUPAL).pathname;
  const r1 = s.sourceProxy.rule({ match: (url) => url.split('?')[0] === leadPath, method: 'GET', action: 'replace', body: bytesB, times: 1 });
  const r2 = s.sourceProxy.rule({ match: (url) => url.split('?')[0] === embedPath, method: 'GET', action: 'replace', body: bytesA, times: 1 });
  const swapped = await engineDone((await tabUpdate()).id);
  s.sourceProxy.remove(r1);
  s.sourceProxy.remove(r2);
  sc.check(r1.hits === 1 && r2.hits === 1, `the connector read each file once with the other file's bytes (${r1.hits} + ${r2.hits} hits)`);
  const stages = [...new Set(swapped.events.map((e) => e.stage).filter((st) => st && /attempt/.test(st)))];
  sc.check(swapped.state === 'preview-ready' ? stages.length >= 2 && swapped.reviewTarget.pages[0].bodySha256 === expected : swapped.error?.code === 'SOURCE_CHANGED_DURING_UPDATE', `${swapped.commandId}: ${swapped.state}${swapped.error ? ` ${swapped.error.code}` : ''} (${stages.join(' / ')}); target body ${swapped.reviewTarget?.pages[0]?.bodySha256 === expected ? 'equals the consistent target (each image in its place)' : 'DIFFERS'}`);
  // Every review target made since the embed was added (this revision) holds the consistent bytes.
  const page = consistent.reviewTarget.pages[0];
  const since = consistent.reviewTarget.createdAt;
  const db = s.integrationDb();
  let mine;
  try {
    mine = db.prepare('SELECT target_id, body FROM review_targets WHERE created_at >= ?').all(since).map((r) => JSON.parse(r.body)).filter((b) => b.pages.some((p) => p.pageId === page.pageId) || b.related.some((r) => r.pageId === page.pageId));
  } finally {
    db.close();
  }
  const wrong = mine.filter((b) => [...b.pages, ...b.related].find((p) => p.pageId === page.pageId).bodySha256 !== expected);
  sc.check(mine.length >= 1 && wrong.length === 0, `no review target of this revision holds the swapped images (${mine.length} target(s) since ${since}: ${mine.map((b) => b.targetId).join(', ')})`);
  sc.set('commands', `${consistent.commandId} preview-ready; ${swapped.commandId} ${swapped.state} (${stages.join(' / ')})`);
});

// ------------------------------------------------------------------ report

await browser.close().catch(() => {});
await s.stopEngine();
const pad = (v, n) => String(v).padEnd(n);
const lines = [];
lines.push('');
lines.push(`Drupal editor integration — end-to-end demo ${RUN}`);
lines.push(`HEAD ${versions.head}  engine src ${versions.engine}  module src ${versions.module}${versions.dirty ? '  (+ uncommitted changes in the worktree)' : ''}`);
lines.push(`Drupal ${container} (one PHP worker)  bucket ${s.bucket}  varnish ${s.varnish.name}  settle delay ${s.settleDelayMs} ms`);
lines.push('');
lines.push(`${pad('ID', 5)} ${pad('RESULT', 6)} SCENARIO`);
for (const r of results) {
  lines.push(`${pad(r.id, 5)} ${pad(r.pass ? 'PASS' : 'FAIL', 6)} ${r.title}`);
  for (const [k, v] of Object.entries(r.ev)) lines.push(`${' '.repeat(13)}${k}: ${v}`);
  for (const c of r.checks.filter((c) => !c.ok)) lines.push(`${' '.repeat(13)}FAILED CHECK: ${c.label}`);
  if (r.error) lines.push(`${' '.repeat(13)}ERROR: ${r.error}`);
}
const failed = results.filter((r) => !r.pass);
lines.push('');
lines.push(`${results.length - failed.length}/${results.length} scenarios PASS${failed.length ? `; FAIL: ${failed.map((r) => r.id).join(', ')}` : ''}`);
lines.push(`screenshots: ${SHOTS}`);
lines.push(`engine log:  ${s.engineLog}`);
lines.push(`kept: bucket ${s.bucket}, project/state ${s.projectRoot}`);
process.stdout.write(`${lines.join('\n')}\n`);
await writeFile(path.join(OUT, 'results.json'), JSON.stringify({ run: RUN, versions, container, bucket: s.bucket, settleDelayMs: s.settleDelayMs, results: results.map((r) => ({ id: r.id, title: r.title, pass: r.pass, evidence: r.ev, checks: r.checks, error: r.error })) }, null, 2));
await writeFile(path.join(OUT, 'engine-proxy-log.json'), JSON.stringify(s.engineProxy.log, null, 1));
await s.close();
if (!argv.has('--keep-varnish')) await s.removeVarnish();
process.exit(failed.length ? 1 : 0);
