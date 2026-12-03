#!/usr/bin/env node
// Builds a compatibility fixture with an OLDER engine, so the current engine
// is checked against state it did not write. Not part of the engine or the
// tests: run by hand, and commit the output.
//
// Pre-migration engine (plain JavaScript under <engine>/src):
//   node tools/compat/make-fixture.mjs --engine /path/to/checkout-at-5c22340 --out test/fixtures/compat-5c22340
//
// R3 P0 (a BUILT engine: <engine>/dist, e.g. a clean checkout of 9084a08 after
// `pnpm build`), the longer scripted sequence and ONE interrupted operation:
//   node tools/compat/make-fixture.mjs --engine /path/to/checkout-at-9084a08 --sequence r3 --case before-cas --out test/fixtures/compat-9084a08-before-cas
//   node tools/compat/make-fixture.mjs --engine /path/to/checkout-at-9084a08 --sequence r3 --case lost-response --out test/fixtures/compat-9084a08-lost-response
//   --case before-cas:    the CAS of the interrupted publication is never sent
//                         (a beforeCas hook crashes; commit_pending, ref unchanged);
//   --case lost-response: the CAS is accepted, then the process is lost before the
//                         commit is recorded (an afterCas hook crashes;
//                         commit_pending, the ref already names the release).
// Each case is its own fixture: an unfinished operation blocks the next one.
// Both are captured before any automatic recovery runs.
//
// Needs the local SeaweedFS (pnpm store:up). It uses a disposable
// foliwake-test-compat-gen-* bucket and deletes it afterwards. SeaweedFS ETags
// are the MD5 of the body, so restoring the dumped objects into a new bucket
// reproduces the exact tokens recorded in the state database.
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { AwsClient } from 'aws4fetch';

const args = process.argv.slice(2);
const option = (name) => args[args.indexOf(name) + 1];
const flag = (name, fallback) => (args.includes(name) ? option(name) : fallback);
const ENGINE = path.resolve(option('--engine'));
const OUT = path.resolve(option('--out'));
const SEQUENCE = flag('--sequence', 'classic');
const CASE = flag('--case', 'before-cas');
if (!['classic', 'r3'].includes(SEQUENCE)) throw new Error(`--sequence must be classic or r3, not ${SEQUENCE}`);
if (!['before-cas', 'lost-response'].includes(CASE)) throw new Error(`--case must be before-cas or lost-response, not ${CASE}`);
if (SEQUENCE === 'classic' && CASE !== 'before-cas') throw new Error('the classic sequence only has the before-cas case');
// A built engine runs from dist/ (TypeScript); a pre-migration one from src/.
const LAYOUT = existsSync(path.join(ENGINE, 'dist', 'publish', 'index.js')) ? 'dist' : 'src';
const engine = (relative) => import(pathToFileURL(path.join(ENGINE, LAYOUT, relative)).href);

const ENDPOINT = 'http://127.0.0.1:8333';
const KEYS = { accessKeyId: 'foliwake-local-access', secretAccessKey: 'foliwake-local-secret-not-for-production' };
const BUCKET = `foliwake-test-compat-gen-${randomBytes(4).toString('hex')}`;
const STORE = { endpoint: ENDPOINT, bucket: BUCKET, region: 'us-east-1', ...KEYS };
const aws = new AwsClient({ ...KEYS, service: 's3', region: 'us-east-1', retries: 0 });
const s3 = async (url, init = {}) => fetch(await aws.sign(url, { ...init, headers: { 'Accept-Encoding': 'identity', ...(init.headers ?? {}) } }));

async function listKeys() {
  const keys = [];
  let token = null;
  for (;;) {
    const query = `list-type=2&max-keys=1000${token ? `&continuation-token=${encodeURIComponent(token)}` : ''}`;
    const xml = await (await s3(`${ENDPOINT}/${BUCKET}?${query}`)).text();
    for (const match of xml.matchAll(/<Key>([^<]*)<\/Key>/g)) keys.push(match[1].replace(/&amp;/g, '&'));
    token = /<NextContinuationToken>([^<]*)<\/NextContinuationToken>/.exec(xml)?.[1] ?? null;
    if (!token) return keys.sort();
  }
}

function get(port, pathname) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: pathname }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, etag: res.headers.etag ?? null, body: Buffer.concat(chunks).toString('utf8') }));
    }).on('error', reject);
  });
}

const git = (cwd, ...argv) => execFileSync('git', argv, { cwd, stdio: 'pipe' }).toString().trim();

const { createPublisher } = await engine('publish/index.js');
const { createS3Store, ensureBucket } = await engine('store/index.js');
const { startOrigin } = await engine('origin/server.js');

const tmp = await mkdtemp(path.join(os.tmpdir(), 'foliwake-compat-gen-'));
const ws = path.join(tmp, 'workspace');
try {
  // The workspace: demo pages, the lesson page, and the frontend code.
  for (const part of ['components', 'scripts', 'styles', 'content']) await cp(path.join(ENGINE, part), path.join(ws, part), { recursive: true });
  await cp(path.join(ENGINE, 'test/fixtures/content/lesson/content/lesson.md'), path.join(ws, 'content/lesson.md'));
  git(ws, 'init', '-q', '-b', 'main');
  for (const [k, v] of [['user.name', 'Fixture'], ['user.email', 'fixture@example.invalid'], ['commit.gpgsign', 'false']]) git(ws, 'config', k, v);
  git(ws, 'add', '-A');
  git(ws, 'commit', '-q', '-m', 'Fixture code');

  const store = createS3Store(STORE);
  await ensureBucket(store);
  const dbPath = path.join(tmp, 'state', 'publisher.sqlite');
  let clock = Date.parse('2026-10-19T00:00:00Z');
  const now = () => new Date((clock += 1000));
  const open = (hooks = {}) => createPublisher({ store, dbPath, cwd: ws, settleDelayMs: 0, now, hooks, site: 'compat' });

  const publisher = await open();
  const init = await publisher.init({ requestedBy: 'fixture' });
  const first = await publisher.publish({ pages: ['home', 'questions', 'help', 'lesson'], requestedBy: 'fixture' });
  await publisher.preview({ requestedBy: 'fixture' });
  const help = path.join(ws, 'content/help.md');
  await writeFile(help, (await readFile(help, 'utf8')).replace('We are here to help', 'We are here to help (second release)'));
  const releases = { init: init.siteRelease, first: first.siteRelease };
  const steps = [init, first];
  if (SEQUENCE === 'r3') {
    // A selected preview of the edited page, as the dashboard prepares one before review.
    const selected = await publisher.preview({ pages: ['help'], requestedBy: 'fixture' });
    if (selected.state !== 'done') throw new Error(`fixture step failed: ${JSON.stringify(selected)}`);
    releases.selectedPreview = selected.siteRelease;
  }
  const second = await publisher.publish({ pages: ['help'], requestedBy: 'fixture' });
  releases.second = second.siteRelease;
  steps.push(second);
  let codeRelease = null;
  if (SEQUENCE === 'r3') {
    // A full rollback to the first release, then a new frontend code release promoted to live.
    const rolled = await publisher.rollback({ to: first.siteRelease, requestedBy: 'fixture' });
    releases.rollback = rolled.siteRelease;
    steps.push(rolled);
    const css = path.join(ws, 'styles/styles.css');
    await writeFile(css, `${await readFile(css, 'utf8')}\n/* fixture: second code release */\n`);
    git(ws, 'commit', '-q', '-am', 'Fixture code, second release');
    const prepared = await publisher.prepareCode({ requestedBy: 'fixture' });
    if (prepared.state !== 'done') throw new Error(`fixture step failed: ${JSON.stringify(prepared)}`);
    const promoted = await publisher.promoteCode({ codeRelease: prepared.codeRelease, requestedBy: 'fixture' });
    releases.codePromote = promoted.siteRelease;
    steps.push(promoted);
    codeRelease = prepared.codeRelease;
  }
  await publisher.runInvalidations({ wait: true });
  publisher.close();
  for (const r of steps) if (r.state !== 'committed') throw new Error(`fixture step failed: ${JSON.stringify(r)}`);

  // Snapshot of what this engine's origin serves for the committed state.
  const origin = await startOrigin({ store, site: 'compat', channel: 'live', port: 0, log() {} });
  const port = origin.address().port;
  const pages = {};
  for (const p of ['/', '/questions', '/help', '/lesson', '/missing']) pages[p] = await get(port, p);
  const codeMatch = /\/code\/(cd_[0-9a-f]{64})\//.exec(pages['/'].body);
  if (codeRelease !== null && codeMatch[1] !== codeRelease) throw new Error(`live serves ${codeMatch[1]}, not the promoted ${codeRelease}`);
  for (const asset of [`/code/${codeMatch[1]}/styles/styles.css`, `/code/${codeMatch[1]}/scripts/components.js`]) pages[asset] = await get(port, asset);
  await new Promise((resolve) => origin.close(resolve));

  // The interrupted operation: a publication of an edited `questions`.
  // before-cas: crashes after commit_pending, before its CAS is sent.
  // lost-response: its CAS is accepted, then it crashes before the commit is recorded.
  const questions = path.join(ws, 'content/questions.md');
  await writeFile(questions, (await readFile(questions, 'utf8')).replace(/(# .*)\n/, '$1 (interrupted edit)\n'));
  const crash = CASE === 'before-cas'
    ? { beforeCas: () => { throw new Error('fixture crash before CAS'); } }
    : { afterCas: () => { throw new Error('fixture crash after an accepted CAS'); } };
  const crashing = await open(crash);
  const interrupted = await crashing.publish({ pages: ['questions'], requestedBy: 'fixture' }).then(
    (r) => ({ resolved: r }),
    (e) => ({ rejected: e.message }),
  );
  crashing.close();
  if (!interrupted.rejected) throw new Error(`the interrupted publication did not crash: ${JSON.stringify(interrupted)}`);

  // Dump.
  await rm(OUT, { recursive: true, force: true });
  await mkdir(path.join(OUT, 'state'), { recursive: true });
  const objects = {};
  for (const key of await listKeys()) {
    const res = await s3(`${ENDPOINT}/${BUCKET}/${key.split('/').map(encodeURIComponent).join('/')}`);
    objects[key] = { contentType: res.headers.get('content-type'), etag: res.headers.get('etag'), base64: Buffer.from(await res.arrayBuffer()).toString('base64') };
  }
  for (const file of await readdir(path.dirname(dbPath))) {
    // SQLite's -shm is a transient index; an empty -wal holds nothing. A non-empty -wal would
    // carry state the database file does not, so it is refused rather than silently dropped.
    if (file.endsWith('-shm')) continue;
    if (file.endsWith('-wal')) {
      if ((await stat(path.join(path.dirname(dbPath), file))).size > 0) throw new Error(`${file} is not empty: the state database was not checkpointed`);
      continue;
    }
    await cp(path.join(path.dirname(dbPath), file), path.join(OUT, 'state', file));
  }
  await cp(ws, path.join(OUT, 'workspace'), { recursive: true, filter: (src) => !src.includes(`${path.sep}.git`) });
  await writeFile(path.join(OUT, 'objects.json'), `${JSON.stringify(objects, null, 1)}\n`);
  await writeFile(
    path.join(OUT, 'expected.json'),
    `${JSON.stringify({
      engine: git(ENGINE, 'rev-parse', 'HEAD'),
      ...(SEQUENCE === 'r3' ? { engineClean: git(ENGINE, 'status', '--porcelain') === '', layout: LAYOUT, sequence: SEQUENCE, case: CASE } : {}),
      site: 'compat',
      releases,
      codeRelease: codeMatch[1],
      interrupted,
      pages,
    }, null, 1)}\n`,
  );
  console.log(`Fixture written to ${OUT}: ${Object.keys(objects).length} objects; interrupted: ${JSON.stringify(interrupted)}`);
} finally {
  const keys = await listKeys().catch(() => []);
  for (const key of keys) await s3(`${ENDPOINT}/${BUCKET}/${key.split('/').map(encodeURIComponent).join('/')}`, { method: 'DELETE' });
  await s3(`${ENDPOINT}/${BUCKET}`, { method: 'DELETE' }).catch(() => {});
  await rm(tmp, { recursive: true, force: true });
}
