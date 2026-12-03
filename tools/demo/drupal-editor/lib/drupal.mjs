// Drupal-side helpers of the demo (TEST ONLY, isolated container): content
// changes "by another editor" (drush), local command rows, file bytes, login
// links and the browser. One-time login links are used inside the browser
// only and never printed.
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';

import { DRUPAL, drupalContainer, drush, drupalPhp, REPO } from './stack.mjs';

const run = promisify(execFile);

/** One-time login link of a user (never print it). */
export async function loginLink(name = null) {
  const out = await drush('uli', `--uri=${DRUPAL}`, '--no-browser', ...(name ? [`--name=${name}`] : []));
  return out.trim().split('\n').pop().trim();
}

const json = async (code) => {
  const out = await drupalPhp(code);
  const line = out.trim().split('\n').filter((l) => l.startsWith('{') || l.startsWith('[')).pop();
  return JSON.parse(line);
};

/** An article translation: uuid, vid, title, alias, status, lead image file. */
export function article(nid, lang = 'en') {
  return json(`
    $n = \\Drupal::entityTypeManager()->getStorage('node')->loadUnchanged(${Number(nid)});
    $t = $n->getTranslation('${lang}');
    $m = $t->get('field_media_image')->entity; $f = $m ? $m->get('field_media_image')->entity : NULL;
    $latest = \\Drupal::entityTypeManager()->getStorage('node')->getLatestRevisionId(${Number(nid)});
    echo json_encode(['nid' => (int) $n->id(), 'uuid' => $n->uuid(), 'lang' => '${lang}', 'vid' => (int) $t->getRevisionId(), 'latest' => (int) $latest, 'title' => $t->getTitle(), 'alias' => $t->path->alias, 'status' => $t->isPublished(), 'file_uri' => $f ? $f->getFileUri() : NULL, 'file_url' => $f ? \\Drupal::service('file_url_generator')->generateString($f->getFileUri()) : NULL, 'file_path' => $f ? \\Drupal::service('file_system')->realpath($f->getFileUri()) : NULL]);
  `);
}

/** A save "by another editor" in Drupal: a new published revision of one translation. */
export function saveArticle(nid, lang, fields = {}, { state = 'published' } = {}) {
  const sets = Object.entries(fields).map(([k, v]) => `$t->set(${JSON.stringify(k)}, ${JSON.stringify(v)});`).join(' ');
  return json(`
    $s = \\Drupal::entityTypeManager()->getStorage('node');
    $n = $s->loadUnchanged(${Number(nid)});
    $t = $n->getTranslation('${lang}');
    ${sets}
    $t->set('moderation_state', '${state}');
    $t->setNewRevision(TRUE);
    $t->setRevisionLogMessage('foliwake demo');
    $t->setRevisionTranslationAffected(TRUE);
    $t->save();
    echo json_encode(['vid' => (int) $t->getRevisionId(), 'latest' => (int) $s->getLatestRevisionId(${Number(nid)}), 'title' => $t->getTitle(), 'status' => $t->isPublished()]);
  `);
}

/**
 * A save WITHOUT a new revision of one translation (what "Create new revision" unchecked does on a
 * site without moderation; the demo profile moderates articles, which forces a revision in the UI, so this uses
 * a syncing save — as migrations and scripts do: same vid, `changed` kept).
 */
export function saveInPlace(nid, lang, fields = {}) {
  // Values travel as JSON in a single-quoted PHP string (objects become arrays, e.g. field_body {value, format}).
  const php = (v) => `'${JSON.stringify(v).replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
  const sets = Object.entries(fields).map(([k, v]) => `$t->set(${JSON.stringify(k)}, json_decode(${php(v)}, TRUE));`).join(' ');
  return json(`
    $s = \\Drupal::entityTypeManager()->getStorage('node');
    $n = $s->loadUnchanged(${Number(nid)});
    $t = $n->getTranslation('${lang}');
    ${sets}
    $t->setNewRevision(FALSE);
    $t->setSyncing(TRUE);
    $t->save();
    $u = $s->loadUnchanged(${Number(nid)})->getTranslation('${lang}');
    echo json_encode(['vid' => (int) $u->getRevisionId(), 'latest' => (int) $s->getLatestRevisionId(${Number(nid)}), 'changed' => (int) $u->getChangedTime(), 'title' => $u->getTitle()]);
  `);
}

/**
 * A second image for an article: a COPY of its lead image file as a new file + image media item,
 * embedded at the end of the body (a new published revision). The caller may then overwrite the
 * copy's bytes in place (same size) so the two files differ. Returns the new file and media.
 */
export function addEmbeddedCopy(nid, lang = 'en') {
  return json(`
    $s = \\Drupal::entityTypeManager()->getStorage('node');
    $n = $s->loadUnchanged(${Number(nid)});
    $t = $n->getTranslation('${lang}');
    $lead = $t->get('field_media_image')->entity->get('field_media_image')->entity;
    $fs = \\Drupal::service('file_system');
    $uri = $fs->copy($lead->getFileUri(), 'public://foliwake-demo-embed-${Number(nid)}.jpg', \\Drupal\\Core\\File\\FileExists::Rename);
    $file = \\Drupal\\file\\Entity\\File::create(['uri' => $uri, 'status' => 1]);
    $file->save();
    $media = \\Drupal\\media\\Entity\\Media::create(['bundle' => 'image', 'name' => 'Foliwake demo embed', 'langcode' => '${lang}', 'status' => 1, 'field_media_image' => ['target_id' => $file->id(), 'alt' => 'Embedded copy']]);
    $media->save();
    $value = $t->get('field_body')->value . '<drupal-media data-entity-type="media" data-entity-uuid="' . $media->uuid() . '"></drupal-media>';
    $t->set('field_body', ['value' => $value, 'format' => 'basic_html']);
    $t->set('moderation_state', 'published');
    $t->setNewRevision(TRUE);
    $t->setRevisionLogMessage('foliwake demo: embedded image');
    $t->save();
    echo json_encode(['file_uuid' => $file->uuid(), 'media_uuid' => $media->uuid(), 'file_uri' => $uri, 'file_path' => $fs->realpath($uri), 'file_url' => \\Drupal::service('file_url_generator')->generateString($uri), 'lead_url' => \\Drupal::service('file_url_generator')->generateString($lead->getFileUri()), 'lead_path' => $fs->realpath($lead->getFileUri())]);
  `);
}

/** Local foliwake_command rows (newest first), optionally only `kind`. */
export function localRows({ kind = null, limit = 20, id = null } = {}) {
  const cond = [kind ? `->condition('kind', ${JSON.stringify(kind)})` : '', id !== null ? `->condition('id', ${Number(id)})` : ''].join('');
  return json(`
    $rows = \\Drupal::database()->select('foliwake_command', 'c')->fields('c', ['id', 'idempotency_key', 'command_id', 'kind', 'state', 'target_id', 'parent_key', 'pages', 'message', 'attempts', 'created', 'changed'])${cond}->orderBy('id', 'DESC')->range(0, ${Number(limit)})->execute()->fetchAll(\\PDO::FETCH_ASSOC);
    echo json_encode(array_values($rows));
  `);
}

export const localRowByKey = async (key) => (await json(`
  $r = \\Drupal::database()->select('foliwake_command', 'c')->fields('c')->condition('idempotency_key', ${JSON.stringify(key)})->execute()->fetchAssoc();
  unset($r['request']);
  echo json_encode([$r]);
`))[0];

export const cron = () => drush('cron');

/** Bytes of a file inside the container. */
export async function readContainerFile(file) {
  const { stdout } = await run('docker', ['exec', drupalContainer(), 'cat', file], { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024 });
  return stdout;
}

/** Overwrites a file inside the container IN PLACE (same inode, same entity: Drupal does not know). */
export function writeContainerFile(file, bytes) {
  return new Promise((resolve, reject) => {
    const child = spawn('docker', ['exec', '-i', drupalContainer(), 'sh', '-c', 'cat > "$1"', 'sh', file], { stdio: ['pipe', 'ignore', 'pipe'] });
    let err = '';
    child.stderr.on('data', (c) => (err += c));
    child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`overwrite ${file} failed: ${err}`))));
    child.stdin.end(bytes);
  });
}

/** A test author with the editor role and the Foliwake permissions (no password: login by one-time link). */
export async function ensureAuthor(name) {
  await drush('role:perm:add', 'editor', 'view foliwake preview,update foliwake preview,publish foliwake website').catch(() => {});
  const exists = await drupalPhp(`echo user_load_by_name(${JSON.stringify(name)}) ? 'yes' : 'no';`);
  if (!exists.includes('yes')) {
    await drupalPhp(`$u = \\Drupal\\user\\Entity\\User::create(['name' => ${JSON.stringify(name)}, 'mail' => ${JSON.stringify(`${name}@example.test`)}, 'status' => 1]); $u->addRole('editor'); $u->save();`);
  }
}

// ------------------------------------------------------------------ browser

export async function launchBrowser() {
  const { chromium } = await import(`${REPO}/node_modules/playwright-core/index.mjs`);
  return chromium.launch({ channel: process.env.FOLIWAKE_TEST_BROWSER_CHANNEL ?? 'chrome', headless: true });
}

/** A logged-in Drupal author (one context = one browser profile) with the review login for the review origin only. */
export async function author(browser, { name = null, reviewOrigin, reviewUser, reviewPassword }) {
  const context = await browser.newContext({ httpCredentials: { username: reviewUser, password: reviewPassword, origin: reviewOrigin, send: 'unauthorized' }, viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  await page.goto(await loginLink(name));
  if (!/\/user\/\d+/.test(new URL(page.url()).pathname)) throw new Error(`login of ${name ?? 'admin'} failed (landed on ${new URL(page.url()).pathname})`);
  return { context, page, name: name ?? 'admin' };
}

/** Visible text of the page (whitespace collapsed). */
export const textOf = async (page, selector = 'body') => (await page.textContent(selector) ?? '').replace(/\s+/g, ' ').trim();
