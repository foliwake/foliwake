// END-TO-END on an ISOLATED test site against the real Ultra stand (the
// acceptance chain): article list → article → images → navigation →
// preview → publish → rollback, in en and es, through the real CLI, the
// real store (a fresh foliwake-test-* bucket on the local SeaweedFS) and the
// live origin (in-process, ephemeral port).
//
// It EDITS Drupal (with drush in the stand's container), so it is gated
// twice: FOLIWAKE_TEST_DRUPAL_EDIT=1 and a reachable stand, store and
// container. Every edited value is recorded first and restored in after()
// (titles, a body paragraph, a media alt text: the stand ends with the same
// content; Drupal keeps the extra revisions — nothing is ever deleted).
//
// The frontend is an isolated fixture: a copy of this repository's
// components/scripts/styles with a navigation snippet (M1: the list link and
// a language switch live in the frontend, not in content).
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { appendFile, readFile, writeFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { promisify } from 'node:util';

import { startSitesOrigin } from '@foliwake/origin/server';
import { loadProjectConfig } from '../../../dist/sites/config.js';
import { createS3Store } from '../../../dist/store/index.js';
import { commitCode } from '../../publish/helpers.js';
import { makeProject } from '../../publish/sites-helpers.js';
import { deleteTestBucket } from '../../store/helpers.js';
import { REPO, installed } from './helpers.js';

const run = promisify(execFile);
const BASE = process.env.FOLIWAKE_TEST_DRUPAL_URL ?? 'http://127.0.0.1:8888';
const CONTAINER = process.env.FOLIWAKE_TEST_DRUPAL_CONTAINER ?? 'drupal-umami-demo';
const USER_VAR = 'DRUPAL_UMAMI_READER_USER';
const PASSWORD_VAR = 'DRUPAL_UMAMI_READER_PASSWORD';
const CLI = path.join(REPO, 'src', 'cli', 'foliwake.js');
const SITE = 'drupal-e2e';
const HOST = `${SITE}.localhost`;

const ok200 = (url) => fetch(url, { signal: AbortSignal.timeout(2000) }).then((r) => r.status === 200, () => false);
const gate = async () => {
  if (process.env.FOLIWAKE_TEST_DRUPAL_EDIT !== '1') return 'edits the Drupal stand: set FOLIWAKE_TEST_DRUPAL_EDIT=1 to run it';
  if (!(await ok200(`${BASE}/jsonapi`))) return `the Drupal stand is not reachable at ${BASE}`;
  if (!(await fetch('http://127.0.0.1:8333', { signal: AbortSignal.timeout(2000) }).then(() => true, () => false))) return 'the local SeaweedFS (127.0.0.1:8333) is not reachable';
  if (!(await run('docker', ['exec', CONTAINER, 'true']).then(() => true, () => false))) return `docker exec ${CONTAINER} is not possible`;
  return false;
};
const skip = await gate();

// ---------------------------------------------------------------- drush (stand edits)

/** Runs PHP in the stand (base64 transport: no shell quoting of content). */
async function php(code) {
  const encoded = Buffer.from(code, 'utf8').toString('base64');
  const { stdout } = await run('docker', ['exec', CONTAINER, 'sh', '-c', `cd /opt/drupal && vendor/bin/drush php:eval "eval(base64_decode('${encoded}'));"`]);
  return stdout;
}
const json = (value) => `json_decode(base64_decode('${Buffer.from(JSON.stringify(value)).toString('base64')}'), TRUE)`;
const readNode = async (nid) => JSON.parse(await php(`$n = \\Drupal\\node\\Entity\\Node::load(${nid}); $o = []; foreach (['en', 'es'] as $l) { $t = $n->getTranslation($l); $o[$l] = ['title' => $t->getTitle(), 'body' => $t->get('field_body')->value, 'status' => (int) $t->isPublished()]; } echo json_encode($o);`));
const editNode = (nid, lang, fields) =>
  php(`$d = ${json(fields)}; $n = \\Drupal\\node\\Entity\\Node::load(${nid})->getTranslation('${lang}'); if (isset($d['title'])) { $n->setTitle($d['title']); } if (isset($d['body'])) { $n->get('field_body')->value = $d['body']; } $n->setNewRevision(TRUE); $n->setRevisionLogMessage('foliwake drupal-connector e2e'); $n->save(); echo 'ok';`);
const readAlt = async (mid, lang) => JSON.parse(await php(`echo json_encode(\\Drupal\\media\\Entity\\Media::load(${mid})->getTranslation('${lang}')->get('field_media_image')->alt);`));
const editAlt = (mid, lang, alt) => php(`$m = \\Drupal\\media\\Entity\\Media::load(${mid})->getTranslation('${lang}'); $m->get('field_media_image')->alt = ${json(alt)}; $m->setNewRevision(TRUE); $m->save(); echo 'ok';`);

const IMAGE = '/opt/drupal/web/sites/default/files/mojito-mocktail.jpg';
const BACKUP = '/tmp/foliwake-e2e-mojito-mocktail.jpg';
const sh = async (command) => (await run('docker', ['exec', CONTAINER, 'sh', '-c', command])).stdout;
const imageSha = async () => (await sh(`sha256sum ${IMAGE}`)).split(' ')[0];
const imageSize = async () => Number((await sh(`wc -c < ${IMAGE}`)).trim());
// Same-size byte change WITHOUT any Drupal entity save: the JFIF X-density (offset 15) 1 → 2 (still a valid JPEG).
const flipDensity = () => sh(`cp -p ${IMAGE} ${BACKUP} && printf '\\002' | dd of=${IMAGE} bs=1 seek=15 count=1 conv=notrunc 2>/dev/null`);
const restoreImage = () => sh(`if [ -f ${BACKUP} ]; then cp -p ${BACKUP} ${IMAGE} && rm -f ${BACKUP}; fi`);

// ---------------------------------------------------------------- live origin

function get(port, pathname) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: encodeURI(pathname), headers: { host: HOST } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, type: res.headers['content-type'] ?? '', body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end();
  });
}

describe('Drupal → Foliwake end to end on an isolated test site (edits the stand, restores it)', { skip }, () => {
  let project;
  let env;
  let store;
  let origin;
  let port;
  const originals = {};
  const restore = [];
  const pages = {};
  const releases = {};

  async function cli(...args) {
    try {
      const { stdout, stderr } = await run(process.execPath, [CLI, ...args, '--site', SITE, '--json'], { cwd: project.root, env, maxBuffer: 64 << 20 });
      return { code: 0, json: stdout.trim() ? JSON.parse(stdout) : null, stderr };
    } catch (error) {
      let parsed = null;
      try {
        parsed = JSON.parse(error.stdout);
      } catch {
        // not JSON
      }
      return { code: error.code, json: parsed, stderr: `${error.stdout ?? ''}${error.stderr ?? ''}` };
    }
  }
  const sync = async () => {
    const result = await cli('source', 'sync');
    const one = result.json?.result?.results?.[0];
    assert.ok(one, result.stderr);
    return one;
  };
  const refs = async (channel) => {
    const got = await store.get(`refs/${channel}.json`);
    return got.status === 'ok' ? JSON.parse(Buffer.from(got.body).toString('utf8')) : null;
  };
  const entries = async (channel) => {
    const prefix = channel === 'preview' ? 'preview/' : '';
    const ref = await refs(channel);
    const sr = JSON.parse(Buffer.from((await store.get(`${prefix}site-releases/${ref.site_release}.json`)).body).toString('utf8'));
    return JSON.parse(Buffer.from((await store.get(`${prefix}content-releases/${sr.content_release}.json`)).body).toString('utf8')).entries;
  };
  /** Preview exactly `ids`, then publish that reviewed preview (--expect). */
  const reviewed = async (ids) => {
    const preview = await cli('preview', ...ids);
    assert.equal(preview.code, 0, preview.stderr);
    const expect = (await refs('preview')).site_release;
    const published = await cli('publish', ...ids, '--expect', expect);
    assert.equal(published.code, 0, published.stderr);
    assert.equal(published.json.state, 'committed', JSON.stringify(published.json));
    return (await refs('live')).site_release;
  };
  const html = async (pathname) => {
    const res = await get(port, pathname);
    assert.equal(res.status, 200, `${pathname}: ${res.status}`);
    return res.body.toString('utf8');
  };

  before(async () => {
    project = await makeProject({ ids: [SITE], buckets: { [SITE]: `foliwake-test-drupal-${randomBytes(4).toString('hex')}` } });
    // Isolated frontend fixture: navigation (M1) — the list link and a language switch.
    const codeRoot = path.join(project.root, `${SITE}-frontend`);
    await appendFile(
      path.join(codeRoot, 'scripts', 'components.js'),
      `\n// Test fixture navigation (M1): the article list and a language switch.\n{\n  const es = document.documentElement.lang === 'es';\n  const nav = document.createElement('nav');\n  nav.setAttribute('data-fixture-nav', '');\n  nav.innerHTML = es ? '<a href="/es/articles">Artículos</a> · <a href="/articles" hreflang="en">English</a>' : '<a href="/articles">Articles</a> · <a href="/es/articles" hreflang="es">Español</a>';\n  document.body.prepend(nav);\n}\n`,
    );
    commitCode(codeRoot, 'fixture navigation');
    const config = JSON.parse(await readFile(project.file, 'utf8'));
    const credentialed = Boolean(process.env[USER_VAR] && process.env[PASSWORD_VAR]);
    config.sites = config.sites.map(({ sources: _content, ...site }) => ({
      ...site,
      sources: [
        {
          id: 'ultra',
          plugin: 'drupal',
          owns: ['/articles', '/es'],
          settings: { baseUrl: BASE, languages: [{ langcode: 'en' }, { langcode: 'es', listTitle: 'Artículos' }] },
          ...(credentialed ? { credentials: { username: USER_VAR, password: PASSWORD_VAR } } : {}),
          operator: { allowPrivateHosts: [new URL(BASE).hostname] },
        },
      ],
    }));
    await writeFile(project.file, JSON.stringify(config, null, 2));
    env = { ...process.env, FOLIWAKE_PLUGINS: installed.registryFile, FOLIWAKE_CONFIG: project.file, FOLIWAKE_SETTLE_DELAY_MS: '20', NODE_NO_WARNINGS: '1' };
    const loaded = await loadProjectConfig({ file: project.file, env });
    const site = loaded.sites.get(SITE);
    assert.ok(site.store.bucket.startsWith('foliwake-test-'));
    store = createS3Store(site.store);
    origin = await startSitesOrigin({ channel: 'live', port: 0, sites: [{ id: SITE, store, liveHosts: [HOST], previewBaseHost: `preview.${HOST}`, defaultBranch: 'main' }], log() {} });
    port = origin.address().port;
    // Record what the test will edit (restored in after()).
    originals.n18 = await readNode(18);
    originals.n17 = await readNode(17);
    originals.alt16es = await readAlt(16, 'es');
    originals.imageSha = await imageSha();
  });

  after(async () => {
    const problems = [];
    for (const step of restore.reverse()) await step().catch((e) => problems.push(e.message));
    await restoreImage().catch((e) => problems.push(e.message));
    if (originals.n18) {
      assert.deepEqual(await readNode(18), originals.n18, 'node 18 restored');
      assert.deepEqual(await readNode(17), originals.n17, 'node 17 restored');
      assert.equal(await readAlt(16, 'es'), originals.alt16es, 'media 16 (es) alt restored');
      assert.equal(await imageSha(), originals.imageSha, 'mojito-mocktail.jpg bytes restored');
    }
    await new Promise((resolve) => (origin ? origin.close(resolve) : resolve()));
    if (project) {
      await deleteTestBucket(project.site(SITE).store).catch((e) => problems.push(e.message));
      await project.cleanup();
    }
    assert.deepEqual(problems, []);
  });

  test('1. init and sync: 16 articles (en, es) and two list pages; sync changes neither preview nor live', async () => {
    assert.equal((await cli('code', 'prepare')).code, 0);
    const liveBefore = await refs('live');
    const first = await sync();
    assert.equal(first.status, 'selected', JSON.stringify(first));
    assert.equal(first.items.length, 18);
    for (const item of first.items) pages[item.document] = item;
    assert.deepEqual(await refs('live'), liveBefore, 'sync never changes refs/live.json');
    assert.equal(await refs('preview'), null, 'nor refs/preview.json');
    const again = await sync();
    assert.equal(again.status, 'unchanged', 'a repeated sync without Drupal changes selects nothing new');
  });

  test('2. DR-11: publishing the list alone adds no article silently; list + articles in one operation works', async () => {
    const listEn = pages['en/list.md'].page_id;
    releases.listOnly = await reviewed([listEn]);
    assert.deepEqual(Object.keys(await entries('live')).sort(), ['/articles'], 'only the selected list page is live');
    const listHtml = await html('/articles');
    const linked = [...listHtml.matchAll(/<a href="(\/articles\/[a-z0-9-]+)"/g)].map((m) => m[1]);
    assert.equal(linked.length, 8);
    assert.equal((await get(port, linked[0])).status, 404, 'its articles are not published (nothing added silently)');

    const all = Object.values(pages).map((p) => p.page_id);
    releases.full = await reviewed(all);
    const live = await entries('live');
    assert.equal(Object.keys(live).length, 18);
    for (const href of linked) assert.equal((await get(port, href)).status, 200, href);
  });

  test('3. served HTML: title, image variants, rewritten paths, languages, navigation in the frontend code', async () => {
    const oatmeal = await html('/articles/give-your-oatmeal-the-ultimate-makeover');
    assert.match(oatmeal, /<html lang="en"/);
    assert.match(oatmeal, /<h1>Give your oatmeal the ultimate makeover<\/h1>/);
    assert.match(oatmeal, /<h2>Soaked dried fruit<\/h2>/);
    const img = /<img src="(\/media\/[0-9a-f]{64}\.jpg)"[^>]*alt="Oatmeal topped with a vibrant mix of berries, nuts, and seeds"/.exec(oatmeal);
    assert.ok(img, 'the article image is a published media variant with its alt text');
    const image = await get(port, img[1]);
    assert.equal(image.status, 200);
    assert.match(image.type, /^image\/jpeg/);
    assert.doesNotMatch(oatmeal, /127\.0\.0\.1:8888|sites\/default\/files/, 'no Drupal URL reaches the public HTML');
    const es = await html('/es/articles/dale-a-tu-avena-el-cambio-de-imagen-definitivo');
    assert.match(es, /<html lang="es"/);
    assert.match(es, /<h1>Dale a tu avena el cambio de imagen definitivo<\/h1>/);
    const esList = await html('/es/articles');
    assert.match(esList, /<h1>Artículos<\/h1>/);
    assert.equal([...esList.matchAll(/<a href="\/es\/articles\/[a-z0-9-]+"/g)].length, 8);
    const script = /<script type="module" src="([^"]*components\.js)"/.exec(oatmeal);
    assert.ok(script);
    const code = (await get(port, script[1])).body.toString('utf8');
    assert.match(code, /data-fixture-nav/);
    assert.match(code, /href="\/es\/articles" hreflang="es">Español/);
  });

  test('4. edit an en article in Drupal → sync → only that article and its list change → preview → publish', async () => {
    restore.push(() => editNode(18, 'en', { title: originals.n18.en.title, body: originals.n18.en.body }));
    await editNode(18, 'en', { title: 'Give your oatmeal the ultimate makeover (edited)', body: originals.n18.en.body.replace('Dark chocolate', 'Very dark chocolate') });
    const before = Object.fromEntries(Object.values(pages).map((p) => [p.document, p.digest]));
    const synced = await sync();
    assert.equal(synced.status, 'selected', JSON.stringify(synced));
    const changed = synced.items.filter((i) => before[i.document] !== i.digest).map((i) => i.document).sort();
    assert.deepEqual(changed, ['en/list.md', 'en/node-18.md']);
    const liveBefore = await entries('live');
    releases.edited = await reviewed([pages['en/node-18.md'].page_id, pages['en/list.md'].page_id]);
    const page = await html('/articles/give-your-oatmeal-the-ultimate-makeover');
    assert.match(page, /<h1>Give your oatmeal the ultimate makeover \(edited\)<\/h1>/);
    assert.match(page, /<h2>Very dark chocolate<\/h2>/);
    assert.match(await html('/articles'), /ultimate makeover \(edited\)<\/a>/);
    const liveAfter = await entries('live');
    const moved = Object.keys(liveAfter).filter((p) => JSON.stringify(liveAfter[p]) !== JSON.stringify(liveBefore[p])).sort();
    assert.deepEqual(moved, ['/articles', '/articles/give-your-oatmeal-the-ultimate-makeover'], 'unrelated live pages are untouched');
  });

  test('5. edit an es article title and a media alt text (media-only change) → sync → publish', async () => {
    restore.push(() => editNode(17, 'es', { title: originals.n17.es.title }));
    restore.push(() => editAlt(16, 'es', originals.alt16es));
    await editNode(17, 'es', { title: `${originals.n17.es.title} (editado)` });
    await editAlt(16, 'es', 'Mojito sin alcohol (texto alternativo editado)');
    const synced = await sync();
    assert.equal(synced.status, 'selected', JSON.stringify(synced));
    const now = Object.fromEntries(synced.items.map((i) => [i.document, i.digest]));
    assert.notEqual(now['es/node-17.md'], pages['es/node-17.md'].digest);
    assert.notEqual(now['es/list.md'], pages['es/list.md'].digest);
    assert.equal(now['en/node-17.md'], pages['en/node-17.md'].digest, 'the en translation is unchanged');
    await reviewed([pages['es/node-17.md'].page_id, pages['es/list.md'].page_id]);
    const es = await html('/es/articles/salta-los-espiritus-con-deliciosos-cocteles-sin-alcohol');
    assert.match(es, /<h1>Salta los espíritus con deliciosos cócteles sin alcohol \(editado\)<\/h1>/);
    assert.match(es, /alt="Mojito sin alcohol \(texto alternativo editado\)"/);

    // Media-only: restore the title, keep the alt edit → the node is back, only the media differs.
    await editNode(17, 'es', { title: originals.n17.es.title });
    const mediaOnly = await sync();
    assert.equal(mediaOnly.status, 'selected');
    const m = Object.fromEntries(mediaOnly.items.map((i) => [i.document, i.digest]));
    assert.notEqual(m['es/node-17.md'], pages['es/node-17.md'].digest, 'the alt text change is detected through the media dependency');
  });

  test('6. rollback to the release before the edits: live shows the original content again', async () => {
    const rolled = await cli('release', 'rollback', releases.full, '--expect', (await refs('live')).site_release, '--yes');
    assert.equal(rolled.code, 0, rolled.stderr);
    assert.match(await html('/articles/give-your-oatmeal-the-ultimate-makeover'), /<h1>Give your oatmeal the ultimate makeover<\/h1>/);
    assert.match(await html('/es/articles/salta-los-espiritus-con-deliciosos-cocteles-sin-alcohol'), /<h1>Salta los espíritus con deliciosos cócteles sin alcohol<\/h1>/);
    assert.equal(Object.keys(await entries('live')).length, 18);
    assert.notEqual((await refs('live')).site_release, releases.full, 'a rollback is recorded as a new release');
  });

  test('7. after restoring Drupal, a sync yields the original page contents again', async () => {
    for (const step of restore.splice(0).reverse()) await step();
    const synced = await sync();
    assert.ok(synced.accepted, JSON.stringify(synced));
    for (const item of synced.items) assert.equal(item.digest, pages[item.document].digest, item.document);
  });

  test('8. item 5: the image file replaced on disk by different bytes of the same size, without any Drupal save → detected by the next sync', async () => {
    const before = await sync();
    assert.ok(before.accepted);
    const size = await imageSize();
    await flipDensity();
    restore.push(restoreImage);
    assert.equal(await imageSize(), size, 'same size');
    assert.notEqual(await imageSha(), originals.imageSha, 'different bytes');
    const after = await sync();
    assert.equal(after.status, 'selected', `must not be "unchanged": ${after.code}: ${after.message}`);
    const was = new Map(before.items.map((i) => [i.document, i]));
    const changed = after.items.filter((i) => was.get(i.document).digest !== i.digest).map((i) => i.document).sort();
    assert.deepEqual(changed, ['en/list.md', 'en/node-17.md', 'es/list.md', 'es/node-17.md'], 'every page showing the image (both file entities point at this file)');
    for (const i of after.items) assert.equal(i.revision, was.get(i.document).revision, `${i.document}: the Drupal revisions are unchanged — only the bytes changed`);
    await restore.pop()();
    assert.equal(await imageSha(), originals.imageSha);
    const back = await sync();
    assert.ok(back.accepted);
    for (const i of back.items) assert.equal(i.digest, was.get(i.document).digest, `${i.document} back to the original digest`);
  });
});
