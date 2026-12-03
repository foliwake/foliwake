// `sync --timings` through the real launcher with the drupal connector over
// HTTP Basic credentials (the JSON:API emulator on 127.0.0.1): the timing
// report is opt-in (stdout and the default stderr are unchanged), lists the
// acquisition phases with request counts and bytes, and never contains a
// credential, a URL or content text. The bucket is never created: sync only
// reads the store (an absent bucket means no published pages).
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { cp, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { promisify } from 'node:util';

import { serveFakeDrupal } from './fake-drupal.js';
import { FakeDrupal, REPO, installed, removeDir, smallSite, tempDir } from './helpers.js';

const CLI = path.join(REPO, 'src/cli/foliwake.js');
const USER = 'timing-reader';
const PASSWORD = 'timing-pass-7f3a9c';
const BASIC = `Basic ${Buffer.from(`${USER}:${PASSWORD}`).toString('base64')}`;

let dir;
let env;
let served;

async function cli(args, extraEnv = {}) {
  try {
    const { stdout, stderr } = await promisify(execFile)(process.execPath, [CLI, ...args, '--config', path.join(dir, 'foliwake.config.json')], { cwd: dir, env: { ...env, ...extraEnv }, maxBuffer: 16 << 20 });
    return { code: 0, stdout, stderr };
  } catch (error) {
    return { code: error.code, stdout: error.stdout, stderr: error.stderr };
  }
}

before(async () => {
  dir = await tempDir('timings');
  served = await serveFakeDrupal((base) => new FakeDrupal({ base, auth: BASIC }));
  smallSite(served.drupal);
  env = { ...process.env, FOLIWAKE_PLUGINS: installed.registryFile, TIMING_USER: USER, TIMING_PASSWORD: PASSWORD, NODE_NO_WARNINGS: '1' };
  delete env.FOLIWAKE_TIMINGS;
  delete env.FOLIWAKE_TIMINGS_FILE;
  for (const sub of ['components', 'scripts', 'styles']) await cp(path.join(REPO, sub), path.join(dir, 'code', sub), { recursive: true });
  await writeFile(
    path.join(dir, 'foliwake.config.json'),
    JSON.stringify({
      version: 1,
      sites: [
        {
          id: 'a',
          code: { root: './code', repository: null },
          sources: [
            {
              id: 'articles',
              plugin: 'drupal',
              owns: ['/articles', '/es'],
              settings: { baseUrl: served.base, languages: [{ langcode: 'en' }, { langcode: 'es', listTitle: 'Artículos' }] },
              credentials: { username: 'TIMING_USER', password: 'TIMING_PASSWORD' },
              operator: { allowPrivateHosts: ['127.0.0.1'] },
            },
          ],
          storage: { endpoint: 'http://127.0.0.1:8333', bucket: `foliwake-test-never-${process.pid}` },
          stateDir: './state',
          liveHosts: ['a.localhost'],
          previewBaseHost: 'preview.a.localhost',
        },
      ],
    }),
  );
});
after(async () => {
  await served?.close();
  await removeDir(dir);
});

/** Everything a timing report must never contain. */
function assertRedacted(text) {
  const forbidden = [PASSWORD, USER, BASIC, BASIC.slice(6), served.base, new URL(served.base).host, '://', 'jsonapi', 'Grow herbs', 'Herbs are', 'Cultiva hierbas', 'Carrots', 'A road', 'Una carretera', 'grow-herbs', 'road.jpg', 'TIMING_PASSWORD'];
  for (const value of forbidden) assert.ok(!text.includes(value), `the timing report contains ${JSON.stringify(value)}`);
}

const skip = process.env.FOLIWAKE_SKIP_STORE === '1' ? 'FOLIWAKE_SKIP_STORE=1: sync reads the store (published pages)' : false;

describe('sync --timings (drupal connector, HTTP Basic)', { skip }, () => {
  test('opt-in: without --timings stdout and stderr carry no timing report', async () => {
    const plain = await cli(['source', 'sync', '--json']);
    assert.equal(plain.code, 0, plain.stdout + plain.stderr);
    const json = JSON.parse(plain.stdout);
    assert.equal(json.result.results[0].status, 'selected', plain.stdout);
    assert.ok(!('timings' in json));
    assert.ok(!/timings/i.test(plain.stderr), plain.stderr);
  });

  test('--json --timings: stdout unchanged in shape, one redacted JSON report on stderr with the acquisition phases', async () => {
    const timed = await cli(['source', 'sync', '--json', '--timings']);
    assert.equal(timed.code, 0, timed.stdout + timed.stderr);
    const json = JSON.parse(timed.stdout);
    assert.equal(json.kind, 'sync');
    assert.equal(json.result.results[0].status, 'unchanged');
    const lines = timed.stderr.trim().split('\n').filter((l) => l.startsWith('{"timings"'));
    assert.equal(lines.length, 1, timed.stderr);
    assertRedacted(timed.stderr);
    const report = JSON.parse(lines[0]).timings;
    assert.equal(report.schema, 'foliwake-timings/1');
    assert.equal(report.command, 'sync');
    const phases = new Map(report.phases.map((p) => [p.path, p]));
    for (const p of [
      'sync/plugins.load',
      'sync/published-pages.read',
      'sync/state.accept',
      'sync/acquire',
      'sync/acquire/session.open',
      'sync/acquire/discovery.scan',
      'sync/acquire/discovery.list',
      'sync/acquire/discovery.list/plugin',
      'sync/acquire/discovery.list/engine.check',
      'sync/acquire/read.page/plugin',
      'sync/acquire/read.page/engine.check',
      'sync/acquire/read.media/plugin',
      'sync/acquire/snapshot.write-file',
      'sync/acquire/engine.render',
      'sync/acquire/engine.items',
      'sync/acquire/snapshot.manifest',
      'sync/acquire/session.close',
      'sync/state.select',
    ]) {
      assert.ok(phases.has(p), `${p} missing; got ${[...phases.keys()].join(', ')}`);
    }
    // The sync's page check decodes images but encodes no variants (preview/publish do).
    assert.ok(!phases.has('sync/acquire/engine.render/media.variants'), 'no variant encoding in a sync');
    const acquire = phases.get('sync/acquire');
    assert.equal(acquire.counters['pages.read'], 5);
    assert.ok(acquire.counters['http.requests'] >= 5);
    assert.ok(acquire.counters['http.bytes.down'] > 0);
    assert.equal(acquire.counters['items.listed'], 5);
    assert.ok(phases.get('sync/acquire/read.page').counters['http.requests'] >= 5, 'the page reads made their own requests');
    assert.equal(report.totals['snapshot.reused'], 1, 'an unchanged sync reuses the snapshot');
    for (const p of report.phases) for (const value of Object.values(p.counters)) assert.equal(typeof value, 'number');
  });

  test('--timings without --json prints a table on stderr; FOLIWAKE_TIMINGS_FILE writes the JSON report to a file', async () => {
    const human = await cli(['source', 'sync', '--timings']);
    assert.equal(human.code, 0, human.stdout + human.stderr);
    assert.match(human.stderr, /^Timings of sync: [\d.]+ ms wall/m);
    assert.match(human.stdout, /Source articles: no changes/);
    assertRedacted(human.stderr);

    const file = path.join(dir, 'timings.json');
    const viaEnv = await cli(['source', 'sync', '--json'], { FOLIWAKE_TIMINGS_FILE: file });
    assert.equal(viaEnv.code, 0, viaEnv.stdout + viaEnv.stderr);
    assert.ok(!viaEnv.stderr.includes('"timings"'), 'the file receives the report, not stderr');
    const text = await readFile(file, 'utf8');
    assertRedacted(text);
    assert.equal(JSON.parse(text).command, 'sync');
  });

  test('FOLIWAKE_TIMINGS_FILE in a missing directory: the command still succeeds (exit 0, stdout unchanged) with a stderr warning', async () => {
    const missing = path.join(dir, 'no-such-dir-for-timings', 'timings.json');
    const run = await cli(['source', 'sync', '--json'], { FOLIWAKE_TIMINGS_FILE: missing });
    assert.equal(run.code, 0, run.stdout + run.stderr);
    const json = JSON.parse(run.stdout);
    assert.equal(json.result.results[0].status, 'unchanged', run.stdout);
    assert.match(run.stderr, /Warning: the timing report could not be written \(ENOENT\)/);
    assert.ok(!run.stderr.includes('no-such-dir-for-timings'), 'the warning names no path');
    assert.ok(!run.stderr.includes('"timings"'), 'the report is not redirected to stderr');
    assertRedacted(run.stderr);
  });
});
