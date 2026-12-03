// R3 P0: a fixed, deterministic publication sequence on the memory store, used for the golden records
// and request traces (golden-records.test.js) and for the reverse-read check (reverse-read.test.js).
// The same steps as tools/compat/make-fixture.mjs --sequence r3, without the interrupted operation:
// init, publish, full preview, selected preview, second publish, full rollback, code prepare + promote.
//
// Determinism is injected in the TEST PROCESS ONLY: a fixed clock (the publisher's `now` option),
// fixed git dates and a counter-based crypto.randomBytes (installDeterministicRandom). No engine
// code is changed for it, and nothing is normalised afterwards: IDs, record bytes and keys are
// compared exactly.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { PROJECT_ROOT } from '../integration/helpers.js';

export const GOLDEN_DIR = path.join(PROJECT_ROOT, 'test/fixtures/golden');
const INPUT = path.join(GOLDEN_DIR, 'workspace');
const SITE = 'golden';
const GIT_DATE = '2026-10-19T00:00:00Z';

/**
 * Replaces crypto.randomBytes with a counter-based generator for this process (ESM named imports
 * follow through syncBuiltinESMExports). Returns a restore function. Run one warm-up sequence with
 * the real generator first: modules that draw random bytes when first loaded must already be loaded,
 * or the counter positions (and so every ID) shift between runs.
 */
export function installDeterministicRandom() {
  const crypto = createRequire(import.meta.url)('node:crypto');
  const original = crypto.randomBytes;
  let counter = 0;
  crypto.randomBytes = (size, callback) => {
    const out = Buffer.alloc(size);
    for (let offset = 0; offset < size; offset += 32) {
      createHash('sha256').update(`golden-random-${(counter += 1)}`).digest().copy(out, offset);
    }
    if (typeof callback === 'function') {
      queueMicrotask(() => callback(null, out));
      return undefined;
    }
    return out;
  };
  syncBuiltinESMExports();
  return () => {
    crypto.randomBytes = original;
    syncBuiltinESMExports();
  };
}

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

// The memory store with a per-step request log (op, key).
function recordingStore(store) {
  let log = [];
  const take = () => {
    const taken = log;
    log = [];
    return taken;
  };
  return {
    take,
    store: {
      kind: store.kind,
      async get(key) {
        log.push(['get', key]);
        return store.get(key);
      },
      async putCreateOnly(key, bytes, contentType) {
        log.push(['putCreateOnly', key]);
        return store.putCreateOnly(key, bytes, contentType);
      },
      async putIfMatch(key, bytes, token, contentType) {
        log.push(['putIfMatch', key]);
        return store.putIfMatch(key, bytes, token, contentType);
      },
    },
  };
}

/**
 * Runs the sequence with the engine built in `engineRoot` (its dist/). Returns the store (the
 * engine's memory store), the per-step traces and a dump of every object. The caller removes `dir`.
 */
export async function runGoldenSequence({ engineRoot = PROJECT_ROOT, timings = false, observe = false } = {}) {
  const engine = (relative) => import(pathToFileURL(path.join(engineRoot, 'dist', relative)).href);
  const { createPublisher } = await engine('publish/index.js');
  const { createMemoryStore } = await engine('store/index.js');
  // R3 D4: with `timings`, each step runs inside the engine's own recorder (withTimings) and its
  // report is kept: phase paths, phase counts and counters (durations are not compared).
  const { withTimings } = timings ? await engine('observability/timings.js') : { withTimings: null };
  const reports = [];

  const dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-golden-'));
  const ws = path.join(dir, 'workspace');
  await cp(INPUT, ws, { recursive: true });
  const env = { ...process.env, GIT_AUTHOR_DATE: GIT_DATE, GIT_COMMITTER_DATE: GIT_DATE };
  const git = (...argv) => execFileSync('git', argv, { cwd: ws, stdio: 'pipe', env });
  git('init', '-q', '-b', 'main');
  for (const [k, v] of [['user.name', 'Fixture'], ['user.email', 'fixture@example.invalid'], ['commit.gpgsign', 'false']]) git('config', k, v);
  git('add', '-A');
  git('commit', '-q', '-m', 'Fixture code');

  const memory = createMemoryStore();
  const rec = recordingStore(memory);
  let clock = Date.parse(GIT_DATE);
  const now = () => new Date((clock += 1000));
  // `media.loading: eager` (2026-11-12): no loading attributes, so bodies keep the bytes of the frozen engine;
  // older engines ignore the option. The default `lazy` is tested in test/content/image-loading.test.js.
  // `observe` (S1 safety test, 2026-11-18): the hooks and progress events each step emits, in order,
  // and the publisher's own rows (intent history, refresh rows, purge log); see golden-intents.test.js.
  const watcher = observe ? observer() : null;
  const publisher = await createPublisher({ store: rec.store, dbPath: path.join(dir, 'state', 'publisher.sqlite'), cwd: ws, settleDelayMs: 0, now, site: SITE, imageLoading: 'eager', ...watcher?.options });

  const steps = [];
  const step = async (name, fn) => {
    rec.take();
    const result = withTimings
      ? await withTimings(name, fn, (report) => {
          reports.push({ step: name, phases: report.phases.map((p) => ({ path: p.path, count: p.count, counters: p.counters })), totals: report.totals });
        })
      : await fn();
    const requests = rec.take();
    if (watcher) watcher.step(name, result, publisher);
    steps.push({
      name,
      result: { state: result.state, siteRelease: result.siteRelease ?? null, generation: result.generation ?? null, codeRelease: result.codeRelease ?? null },
      // Independent object operations run concurrently (bounded lanes), so the full order is not
      // deterministic: the multiset of exact (op, key) pairs is compared, plus the ordered sequence
      // of ref requests, which the publisher issues one after another.
      requests: requests.map(([op, key]) => `${op} ${key}`).sort(),
      refSequence: requests.filter(([, key]) => key.startsWith('refs/') || key.startsWith('preview/refs/')).map(([op, key]) => `${op} ${key}`),
    });
    return result;
  };
  try {
    await step('init', () => publisher.init({ requestedBy: 'golden' }));
    const first = await step('publish', () => publisher.publish({ pages: ['home', 'questions', 'help', 'lesson'], requestedBy: 'golden' }));
    await step('preview', () => publisher.preview({ requestedBy: 'golden' }));
    const help = path.join(ws, 'content/help.md');
    await writeFile(help, (await readFile(help, 'utf8')).replace('We are here to help', 'We are here to help (second release)'));
    await step('selected-preview', () => publisher.preview({ pages: ['help'], requestedBy: 'golden' }));
    await step('second-publish', () => publisher.publish({ pages: ['help'], requestedBy: 'golden' }));
    await step('rollback', () => publisher.rollback({ to: first.siteRelease, requestedBy: 'golden' }));
    const css = path.join(ws, 'styles/styles.css');
    await writeFile(css, `${await readFile(css, 'utf8')}\n/* fixture: second code release */\n`);
    git('commit', '-q', '-am', 'Fixture code, second release');
    const prepared = await step('code-prepare', () => publisher.prepareCode({ requestedBy: 'golden' }));
    await step('code-promote', () => publisher.promoteCode({ codeRelease: prepared.codeRelease, requestedBy: 'golden' }));
    await step('invalidations', async () => {
      await publisher.runInvalidations({ wait: true });
      return { state: 'done' };
    });
    if (observe) await migrationSteps(step, publisher, ws, git);
    if (watcher) watcher.purgeLog = JSON.parse(JSON.stringify(publisher.purgeLog()));
  } finally {
    publisher.close();
  }

  const objects = {};
  const records = {};
  for (const key of memory.keys().sort()) {
    const got = await memory.get(key);
    objects[key] = { contentType: got.contentType, size: got.body.length, sha256: sha256(got.body) };
    if (key.endsWith('.json')) records[key] = got.body.toString('utf8');
  }
  const observed = watcher ? { steps: watcher.steps, purgeLog: watcher.purgeLog } : null;
  return { dir, ws, store: memory, steps, objects, records, timings: reports, observed, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

// Hooks and progress events, in the order the publisher emits them, then per step the rows the
// publisher keeps for the step's operation. Times are kept as they are: the clock is fixed.
function observer() {
  let events = [];
  const hook = (name) => (intent) => {
    events.push(`hook ${name} ${intent.kind} ${intent.state}`);
  };
  const names = ['afterPrepared', 'beforeCas', 'afterCas', 'afterCodePin', 'afterPin'];
  const hooks = Object.fromEntries(names.map((name) => [name, hook(name)]));
  hooks.afterSnapshot = (observation) => {
    events.push(`hook afterSnapshot ${Object.keys(observation).sort().join(',')}`);
  };
  const onProgress = (event) => {
    const extra = Object.keys(event).filter((key) => !['operationId', 'kind', 'stage', 'pages'].includes(key));
    events.push(`progress ${event.kind} ${event.stage} [${event.pages.join(',')}] {${extra.sort().join(',')}}`);
  };
  const watcher = {
    options: { hooks, onProgress },
    steps: [],
    purgeLog: [],
    step(name, result, publisher) {
      const id = result.operationId ?? null;
      // SQLite rows have no prototype: a JSON round trip makes them plain objects, as in the fixture.
      const plain = (rows) => JSON.parse(JSON.stringify(rows));
      const rows = id ? plain({ history: publisher.history(id), invalidations: publisher.invalidations(id) }) : {};
      watcher.steps.push({ name, state: result.state, events, ...rows });
      events = [];
    },
  };
  return watcher;
}

// Only when observing (the records golden predates them): a third code release taken live
// through a whole-site migration, prepared then committed.
async function migrationSteps(step, publisher, ws, git) {
  const css = path.join(ws, 'styles/styles.css');
  await writeFile(css, `${await readFile(css, 'utf8')}\n/* fixture: migration code release */\n`);
  git('commit', '-q', '-am', 'Fixture code, migration release');
  const code = await step('migration-code', () => publisher.prepareCode({ requestedBy: 'golden' }));
  const prepared = await step('migration-prepare', () =>
    publisher.prepareMigration({ codeRelease: code.codeRelease, requestedBy: 'golden' }),
  );
  await step('migration-commit', () =>
    publisher.commitMigration({ preview: prepared.siteRelease, requestedBy: 'golden' }),
  );
}
