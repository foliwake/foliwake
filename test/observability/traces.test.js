// Trace spans (src/observability/traces.ts, span-layer.ts, otel.ts, export.ts, attributes.ts):
// phases are spans only inside an entry and only with OTEL_EXPORTER_OTLP_ENDPOINT; their
// attributes come from a fixed allow-list; nothing is loaded without that environment; logs
// carry the active span's IDs. The deploy's spans against SeaweedFS and the CLI's delivery to a
// collector are in traces-deploy.test.js.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import { InMemorySpanExporter } from '@opentelemetry/sdk-trace-base';
import { storeRequest } from '@foliwake/versioned-repository/instrumentation';

import { createCaller } from '../../dist/core/index.js';
import { createExecutor } from '../../dist/core/operations/executor.js';
import { ATTRIBUTE_KEYS } from '../../dist/observability/attributes.js';
import { withContext } from '../../dist/observability/context.js';
import { EXPORT_TIMEOUT_MS, FLUSH_TIMEOUT_MS, MAX_SPANS_PER_TRACE, configureExport, withTraceExport } from '../../dist/observability/export.js';
import { configureLogging, log } from '../../dist/observability/logging.js';
import { count, phase, phaseSync, startPhase, timingLabel, withTimings } from '../../dist/observability/timings.js';
import { spansOn, traceDetached, traceEntry, traceRequest } from '../../dist/observability/traces.js';
import { asRole, coreErrorOf, fakeRuntime, operator } from '../core/helpers.js';
import { PROJECT_ROOT } from '../integration/helpers.js';
import { openTelemetryModules, writeResolveHook } from './resolve-hook.js';

const ENDPOINT = { OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:4318' };
const ERROR = 2; // SpanStatusCode.ERROR
const CO = `co_${'a'.repeat(32)}`;
const SR = `sr_${'b'.repeat(32)}`;
const CD = `cd_${'c'.repeat(64)}`;
const CR = `cr_${'d'.repeat(64)}`;

/** Keeps its spans at shutdown (InMemorySpanExporter forgets them then). */
class KeptSpans extends InMemorySpanExporter {
  shutdown() {
    return Promise.resolve();
  }
}

/** Runs `fn` with an in-memory export of `env`; resolves to its finished spans. */
async function spansOf(fn, env = ENDPOINT) {
  const exporter = new KeptSpans();
  const configured = await configureExport(env, { createExporter: () => exporter });
  assert.ok(configured, 'the export is configured');
  try {
    await fn();
  } finally {
    await configured.shutdown();
  }
  return exporter.getFinishedSpans();
}

const parentOf = (span) => span.parentSpanContext?.spanId ?? null;
const named = (spans, name) => spans.filter((span) => span.name === name);
const one = (spans, name) => {
  const found = named(spans, name);
  assert.equal(found.length, 1, `one span ${name} among ${spans.map((s) => s.name).join(', ')}`);
  return found[0];
};

after(() => configureLogging());

test('without OTEL_EXPORTER_OTLP_ENDPOINT: no export, the exporter factory is never called, phases make no spans', async () => {
  let created = 0;
  const factory = () => {
    created += 1;
    return new KeptSpans();
  };
  for (const env of [{}, { OTEL_EXPORTER_OTLP_ENDPOINT: '' }, { ...ENDPOINT, OTEL_SDK_DISABLED: 'true' }]) {
    assert.equal(await configureExport(env, { createExporter: factory }), null);
  }
  assert.equal(created, 0);
  assert.equal(spansOn(), false);
  assert.equal(await traceEntry('code.deploy', () => phase('deploy.rebuild', async () => 7)), 7);
  assert.equal(await withTraceExport(async () => 'ran', {}), 'ran');
  assert.equal(spansOn(), false);
});

test('without the environment no OpenTelemetry module is loaded (a fresh process)', async () => {
  // Every module the process resolves, recorded by a resolve hook; the export and a traced phase run.
  const dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-traces-'));
  try {
    const hook = path.join(dir, 'record-resolve.mjs');
    const seen = path.join(dir, 'resolved.json');
    await writeResolveHook(hook, seen);
    const script = [
      "const { withTraceExport } = await import('./dist/observability/export.js');",
      "const { traceEntry } = await import('./dist/observability/traces.js');",
      "const { phase } = await import('./dist/observability/timings.js');",
      "await withTraceExport(() => traceEntry('code.deploy', () => phase('deploy.rebuild', async () => 1)), {});",
    ].join('\n');
    const run = spawnSync(process.execPath, ['--import', hook, '--input-type=module', '-e', script], { cwd: PROJECT_ROOT, encoding: 'utf8', env: { ...process.env, OTEL_EXPORTER_OTLP_ENDPOINT: '' } });
    assert.equal(run.status, 0, run.stderr);
    const urls = JSON.parse(await readFile(seen, 'utf8'));
    assert.ok(urls.some((url) => url.endsWith('/dist/observability/traces.js')), 'the hook saw the modules');
    assert.deepEqual(openTelemetryModules(urls), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

/** A child process ending a traced command, its collector `collector`'s; killed if still alive after `capMs`. */
async function endCommandAgainst(collector, capMs = FLUSH_TIMEOUT_MS + 6000) {
  const sockets = new Set();
  collector.on('connection', (socket) => sockets.add(socket));
  await new Promise((resolve) => collector.listen(0, '127.0.0.1', resolve));
  const script = [
    "const { withTraceExport } = await import('./dist/observability/export.js');",
    "const { traceEntry } = await import('./dist/observability/traces.js');",
    "const { phase } = await import('./dist/observability/timings.js');",
    "await withTraceExport(() => traceEntry('code.deploy', () => phase('deploy.rebuild', async () => 1)));",
  ].join('\n');
  const started = Date.now();
  try {
    const { status, stderr } = await new Promise((resolve) => {
      const env = { ...process.env, OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${collector.address().port}` };
      const child = spawn(process.execPath, ['--input-type=module', '-e', script], { cwd: PROJECT_ROOT, env, stdio: ['ignore', 'ignore', 'pipe'] });
      const cap = setTimeout(() => child.kill('SIGKILL'), capMs);
      let output = '';
      child.stderr.on('data', (chunk) => (output += chunk));
      child.on('close', (code) => {
        clearTimeout(cap);
        resolve({ status: code, stderr: output });
      });
    });
    return { status, stderr, took: Date.now() - started };
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => collector.close(resolve));
  }
}

test('the end of a command with a collector that never answers: the process exits within the flush timeout', async () => {
  // Accepts every export request and never answers it.
  const { status, stderr, took } = await endCommandAgainst(createServer(() => {}));
  assert.equal(status, 0, stderr);
  assert.ok(took < FLUSH_TIMEOUT_MS + 1500, `the process exited after ${took} ms`);
  assert.match(stderr, /Traces/, 'a warning says the traces were not delivered');
});

test('the end of a command with a collector that answers one byte a second: the process exits within the flush timeout', async () => {
  // Answers every export request with a body that never ends: a byte a second keeps the socket active.
  const timers = new Set();
  const trickling = createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    const timer = setInterval(() => res.write(' '), 1000);
    timers.add(timer);
    res.on('close', () => clearInterval(timer));
  });
  let ended;
  try {
    ended = await endCommandAgainst(trickling);
  } finally {
    for (const timer of timers) clearInterval(timer);
  }
  assert.equal(ended.status, 0, ended.stderr);
  assert.ok(ended.took < FLUSH_TIMEOUT_MS + 1500, `the process exited after ${ended.took} ms`);
  assert.match(ended.stderr, /Traces/, 'a warning says the traces were not delivered');
});

test('a root that ends outside the context its error came from: the error code is vetted in that context (private values, unreadable)', async () => {
  const privateValues = { codeRoot: '/srv/acme', stateDir: '/srv/acme/.foliwake', roots: [], words: ['ACME_PRIVATE', null] };
  const rejecting = (code) => async () => {
    throw Object.assign(new Error('refused'), { code });
  };
  const spans = await spansOf(async () => {
    await traceEntry('code.deploy', () => withContext({ site: 'acme' }, rejecting('DEPLOY_BUSY'), 'unreadable')).catch(() => {});
    await traceEntry('publish', () => withContext({ site: 'acme' }, rejecting('ACME_PRIVATE'), privateValues)).catch(() => {});
    await traceEntry('preview', () => withContext({ site: 'acme' }, rejecting('DEPLOY_BUSY'), privateValues)).catch(() => {});
  });
  const deploy = one(spans, 'foliwake.code.deploy');
  assert.equal(deploy.status.code, ERROR);
  assert.deepEqual(deploy.attributes, { 'foliwake.site': 'invalid' }, 'unreadable site values: no code either');
  assert.deepEqual(one(spans, 'foliwake.publish').attributes, { 'foliwake.site': 'acme' }, 'a code that is a private word is not recorded');
  assert.equal(one(spans, 'foliwake.publish').status.code, ERROR);
  assert.deepEqual(one(spans, 'foliwake.preview').attributes, { 'foliwake.site': 'acme', 'foliwake.error.code': 'DEPLOY_BUSY' }, 'a recordable code is kept');
});

test('phases are spans of the entry: names, nesting, inclusive counters, labels on the span and the root', async () => {
  const spans = await spansOf(() =>
    traceEntry('code.deploy', () =>
      withTimings('code.deploy', async () => {
        await withContext({ site: 'acme', operation: CO }, async () => {
          await phase('deploy.code-prepare', async () => count('store.requests', 2));
          await phase('deploy.rebuild', async () => {
            await phase('content.prepare', async () => {
              count('store.requests', 3);
              count('store.bytes.down', 100);
              count('pages.built', 4);
              count('upload.created', 9); // not a span counter
            });
            phaseSync('engine.check', () => timingLabel('release', SR));
            const end = startPhase('cache.settle');
            end();
          });
        });
      }, () => {}),
    ),
  );
  const root = one(spans, 'foliwake.code.deploy');
  const command = one(spans, 'code.deploy');
  const rebuild = one(spans, 'deploy.rebuild');
  assert.equal(parentOf(root), null);
  assert.equal(parentOf(command), root.spanContext().spanId);
  assert.equal(parentOf(one(spans, 'deploy.code-prepare')), command.spanContext().spanId);
  assert.equal(parentOf(rebuild), command.spanContext().spanId);
  for (const child of ['content.prepare', 'engine.check', 'cache.settle']) assert.equal(parentOf(one(spans, child)), rebuild.spanContext().spanId);
  assert.ok(spans.every((span) => span.spanContext().traceId === root.spanContext().traceId), 'one trace');
  // Counters: inclusive, only the three span counters.
  assert.deepEqual(rebuild.attributes, { 'foliwake.store.requests': 3, 'foliwake.store.bytes.down': 100, 'foliwake.pages.built': 4 });
  assert.equal(command.attributes['foliwake.store.requests'], 5);
  assert.equal(root.attributes['foliwake.pages.built'], 4);
  // Labels: on the span where they were set and on the root.
  assert.equal(command.attributes['foliwake.site'], 'acme');
  assert.equal(root.attributes['foliwake.operation'], CO);
  assert.equal(one(spans, 'engine.check').attributes['foliwake.release.site'], SR);
  assert.equal(root.attributes['foliwake.release.site'], SR);
});

test('scrubbing: a URL, path or secret in a label becomes "invalid"; only allow-listed keys; an error is a status and a code, never its message', async () => {
  const secret = 'AKIAABCDEFGHIJKLMNOP';
  const spans = await spansOf(() =>
    traceEntry('code.deploy', () =>
      withContext({ site: 'https://bucket.example/acme?X-Amz-Signature=abc', operation: '/srv/sites/acme/state.db', branch: `feature/${secret}?token=1`, release: 'sr_not-hex', job: '../../etc/passwd', command: 'cmd_1', connection: 'conn' }, async () => {
        timingLabel('engine', 'not a revision');
        timingLabel('url', 'https://example.com/x');
        await phase('deploy.release', async () => {
          throw Object.assign(new Error(`could not read /srv/sites/acme with ${secret}`), { code: 'DEPLOY_BUSY' });
        }).catch(() => {});
        await phase('deploy.review', async () => {
          throw new Error('no code: https://example.com/x');
        }).catch(() => {});
        await phase('https://evil.example/', async () => {});
      }),
    ),
  );
  const root = one(spans, 'foliwake.code.deploy');
  assert.deepEqual(root.attributes, {
    'foliwake.site': 'invalid',
    'foliwake.operation': 'invalid',
    'foliwake.branch': 'invalid',
    'foliwake.release.site': 'invalid',
    'foliwake.job': 'invalid',
    'foliwake.engine.revision': 'invalid',
  });
  const release = one(spans, 'deploy.release');
  assert.equal(release.status.code, ERROR);
  assert.equal(release.status.message, undefined);
  assert.deepEqual(release.attributes, { 'foliwake.error.code': 'DEPLOY_BUSY' });
  assert.equal(one(spans, 'deploy.review').status.code, ERROR);
  assert.deepEqual(one(spans, 'deploy.review').attributes, {});
  assert.equal(named(spans, 'invalid').length, 1, 'a phase name that is not a phase name is "invalid"');
  for (const span of spans) {
    for (const key of Object.keys(span.attributes)) assert.ok(ATTRIBUTE_KEYS.has(key), `${span.name}: ${key} is allow-listed`);
    assert.equal(span.events.length, 0, 'no events (no exception messages or stacks)');
    const text = JSON.stringify([span.name, span.attributes, span.status, span.resource.attributes]);
    for (const word of ['/srv/', 'example.com', 'evil', 'bucket', secret, 'passwd', 'cmd_1', 'conn']) assert.ok(!text.includes(word), `${span.name} holds no ${word}`);
  }
});

test('every release kind and identifier of the right form is kept', async () => {
  const spans = await spansOf(() =>
    traceEntry('code.deploy', async () => {
      for (const release of [SR, CD, CR]) timingLabel('release', release);
      timingLabel('branch', 'feature/hero');
      timingLabel('org', 'acme-org');
      timingLabel('job', 'job_0123456789abcdef');
      timingLabel('engine', `${'e'.repeat(40)}+dirty`);
    }),
  );
  assert.deepEqual(one(spans, 'foliwake.code.deploy').attributes, {
    'foliwake.release.site': SR,
    'foliwake.release.code': CD,
    'foliwake.release.content': CR,
    'foliwake.branch': 'feature/hero',
    'foliwake.org': 'acme-org',
    'foliwake.job': 'job_0123456789abcdef',
    'foliwake.engine.revision': `${'e'.repeat(40)}+dirty`,
  });
});

test('entries: a nested entry adds no span; a detached entry is a root of its own, linked to the active span; phases outside any trace are no spans', async () => {
  const spans = await spansOf(async () => {
    await phase('orphan', async () => {});
    await traceEntry('code.deploy', () => traceEntry('code.deploy', () => traceDetached('operation.preview', () => phase('publish', async () => {}))));
    await traceDetached('operation.sync', async () => {});
  });
  assert.deepEqual(spans.map((s) => s.name).sort(), ['foliwake.code.deploy', 'foliwake.operation.preview', 'foliwake.operation.sync', 'publish']);
  const submitter = one(spans, 'foliwake.code.deploy');
  const detached = one(spans, 'foliwake.operation.preview');
  assert.equal(parentOf(detached), null);
  assert.notEqual(detached.spanContext().traceId, submitter.spanContext().traceId);
  assert.deepEqual(detached.links.map((link) => link.context.spanId), [submitter.spanContext().spanId]);
  assert.equal(parentOf(one(spans, 'publish')), detached.spanContext().spanId);
  assert.deepEqual(one(spans, 'foliwake.operation.sync').links, []);
});

test('an operation the executor runs after its submission answered: a trace of its own, linked to the submitter; its counters stay its own', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-traces-executor-'));
  const dbPath = path.join(dir, 'operations.sqlite');
  const site = { id: 'acme', org: 'acme-org', privateValues: { words: [] } };
  const runtime = { logDetail: () => {}, sites: async () => [site], siteSettings: async () => ({ id: 'acme', dbPath, stateDir: dir, lockWaitMs: 2000 }) };
  let start;
  const started = new Promise((resolve) => (start = resolve));
  let submissionSettled = false;
  let workAfterSubmission = false;
  const executor = createExecutor({
    handlers: {
      unpublish: async () => {
        await started;
        workAfterSubmission = submissionSettled;
        await phase('upload.content', async () => count('store.requests', 4));
        return { outcome: { state: 'succeeded' } };
      },
    },
  });
  let accepted;
  try {
    const spans = await spansOf(async () => {
      accepted = await traceEntry('unpublish', () => executor.submit({ runtime, grant: operator, site, kind: 'unpublish', input: { site: 'acme', pages: ['home'] }, idempotencyKey: null }));
      submissionSettled = true; // its root has ended (traceEntry settles after ending it)
      start();
      await executor.close();
    });
    const submitter = one(spans, 'foliwake.unpublish');
    const operation = one(spans, 'foliwake.operation.unpublish');
    // Ordered by the test itself: span times of two traces come from different anchored clocks and are
    // not comparable to the millisecond, so the order is not read from them.
    assert.equal(workAfterSubmission, true, 'the operation did its work after the submission had ended');
    assert.deepEqual(submitter.attributes, {}, 'nothing of the operation was written to the ended submission');
    assert.equal(parentOf(operation), null);
    assert.deepEqual(operation.links.map((link) => link.context.spanId), [submitter.spanContext().spanId]);
    assert.deepEqual(operation.attributes, { 'foliwake.operation': accepted.id, 'foliwake.site': 'acme', 'foliwake.org': 'acme-org', 'foliwake.store.requests': 4 });
    assert.equal(parentOf(one(spans, 'upload.content')), operation.spanContext().spanId);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a refused core mutation (tRPC result { ok: false }) ends its root as an error with the core code', async () => {
  const { runtime } = fakeRuntime({ org: 'acme' });
  const spans = await spansOf(async () => {
    const refused = await coreErrorOf(createCaller(runtime, { grant: asRole('acme', 'author') }).code.deploy({ site: 'acme', rev: 'a'.repeat(40) }));
    assert.equal(refused.coreError.code, 'ROLE_FORBIDS');
  });
  const root = one(spans, 'foliwake.code.deploy');
  assert.equal(root.status.code, ERROR);
  assert.equal(root.status.message, undefined);
  assert.deepEqual(root.attributes, { 'foliwake.error.code': 'ROLE_FORBIDS' });
});

test('a value of the right form is "invalid" when it holds a private value of the site or looks like a secret', async () => {
  const privateValues = { codeRoot: '/srv/acme', stateDir: '/srv/acme/.foliwake', roots: [], words: ['acme-bucket', 'org-secret', null] };
  const secret = 'AKIAABCDEFGHIJKLMNOP';
  const spans = await spansOf(async () => {
    await traceEntry('code.deploy', () =>
      withContext({ site: 'acme-bucket', org: 'org-secret', branch: `feature/${secret}` }, async () => {
        await phase('deploy.release', async () => {
          throw Object.assign(new Error('refused'), { code: secret });
        }).catch(() => {});
      }, privateValues),
    );
    await traceEntry('publish', () => withContext({ site: 'acme-bucket' }, async () => {}));
    await traceEntry('preview', () => withContext({ site: 'acme' }, async () => {}, 'unreadable'));
  });
  assert.deepEqual(one(spans, 'foliwake.code.deploy').attributes, { 'foliwake.site': 'invalid', 'foliwake.org': 'invalid', 'foliwake.branch': 'invalid' });
  const release = one(spans, 'deploy.release');
  assert.equal(release.status.code, ERROR);
  assert.deepEqual(release.attributes, {}, 'a secret-shaped error code is not recorded');
  assert.deepEqual(one(spans, 'foliwake.publish').attributes, { 'foliwake.site': 'acme-bucket' }, 'the same ID outside that site is kept');
  assert.deepEqual(one(spans, 'foliwake.preview').attributes, { 'foliwake.site': 'invalid' }, 'unreadable site values: nothing is recorded');
  for (const span of spans) assert.ok(!JSON.stringify(span.attributes).includes(secret));
});

test(`at most ${MAX_SPANS_PER_TRACE} spans per trace; the root counts the phases beyond`, async () => {
  const spans = await spansOf(() =>
    traceEntry('publish', async () => {
      for (let i = 0; i < MAX_SPANS_PER_TRACE + 5; i++) await phase('read.page', async () => {});
    }),
  );
  assert.equal(spans.length, MAX_SPANS_PER_TRACE);
  assert.equal(one(spans, 'foliwake.publish').attributes['foliwake.spans.dropped'], 6);
});

test('store requests: counters only by default; one span each with FOLIWAKE_TRACE_STORE_REQUESTS=1 (operation, size, status; never the key)', async () => {
  const requests = () =>
    traceEntry('publish', () =>
      phase('upload.content', async () => {
        storeRequest('get', 12, 200, 2048);
        storeRequest('putifmatch', 5, 503, 0);
        storeRequest('get', 30, null, 0);
      }),
    );
  const off = await spansOf(requests);
  assert.deepEqual(off.map((s) => s.name).sort(), ['foliwake.publish', 'upload.content']);
  const on = await spansOf(requests, { ...ENDPOINT, FOLIWAKE_TRACE_STORE_REQUESTS: '1' });
  const upload = one(on, 'upload.content');
  const store = on.filter((s) => s.name.startsWith('store.'));
  assert.deepEqual(store.map((s) => s.name), ['store.get', 'store.putifmatch', 'store.get']);
  assert.ok(store.every((s) => parentOf(s) === upload.spanContext().spanId));
  assert.deepEqual(store.map((s) => s.attributes['foliwake.store.bytes.down']), [2048, 0, 0]);
  assert.deepEqual(store.map((s) => s.status.code), [0, ERROR, ERROR]);
});

test('origin requests: none traced by default; with FOLIWAKE_TRACE_ORIGIN_RATIO=1 each is a root ended with its response, 5xx an error', async () => {
  const request = (status) => {
    const res = Object.assign(new EventEmitter(), { statusCode: status });
    traceRequest('origin.live', res, () => phase('read.page', async () => {}));
    return res;
  };
  const none = await spansOf(async () => {
    request(200).emit('close');
  });
  assert.deepEqual(none, []);
  const all = await spansOf(async () => {
    const ok = request(200);
    const failed = request(502);
    await new Promise((resolve) => setImmediate(resolve));
    ok.emit('close');
    failed.emit('close');
  }, { ...ENDPOINT, FOLIWAKE_TRACE_ORIGIN_RATIO: '1' });
  const roots = named(all, 'foliwake.origin.live');
  assert.equal(roots.length, 2);
  assert.deepEqual(roots.map((s) => s.status.code).sort(), [0, ERROR]);
  assert.equal(named(all, 'read.page').length, 2);
});

test('logs carry trace_id and span_id while a span is active, and not otherwise', async () => {
  const lines = [];
  configureLogging({ format: 'json', write: (line) => lines.push(JSON.parse(line)) });
  let ids;
  const spans = await spansOf(() =>
    traceEntry('code.deploy', () =>
      phase('deploy.rebuild', async () => {
        log('deploy').info('inside');
        ids = lines.at(-1).properties;
      }),
    ),
  );
  log('deploy').info('outside');
  const rebuild = one(spans, 'deploy.rebuild');
  assert.equal(ids.trace_id, rebuild.spanContext().traceId);
  assert.equal(ids.span_id, rebuild.spanContext().spanId);
  assert.match(ids.trace_id, /^[0-9a-f]{32}$/);
  assert.equal(lines.at(-1).properties.trace_id, undefined);
});

test('the resource: service name and version, deployment environment; no host, process or path', async () => {
  const spans = await spansOf(() => traceEntry('code.deploy', async () => {}), { ...ENDPOINT, FOLIWAKE_ENVIRONMENT: 'staging', FOLIWAKE_ENGINE_REVISION: 'f'.repeat(40) });
  const resource = spans[0].resource.attributes;
  assert.equal(resource['service.name'], 'foliwake');
  assert.equal(resource['service.version'], 'f'.repeat(40));
  assert.equal(resource['deployment.environment.name'], 'staging');
  assert.deepEqual(Object.keys(resource).filter((key) => /^(host|process|os|container)\./.test(key)), []);
});

test('an export that does not answer is given up after the export timeout, with a warning; the work is unaffected', async () => {
  const lines = [];
  configureLogging({ format: 'json', write: (line) => lines.push(JSON.parse(line)) });
  // Answers only after the batch processor has given up (and then lets the process end).
  const stuck = { export: (_spans, done) => setTimeout(() => done({ code: 0 }), FLUSH_TIMEOUT_MS + 500), shutdown: async () => {} };
  const configured = await configureExport(ENDPOINT, { createExporter: () => stuck });
  assert.equal(await traceEntry('code.deploy', async () => 'done'), 'done');
  const started = Date.now();
  await configured.shutdown();
  const took = Date.now() - started;
  assert.ok(took >= EXPORT_TIMEOUT_MS - 50 && took < FLUSH_TIMEOUT_MS, `${took} ms`);
  assert.match(lines.at(-1).message, /^Traces could not be flushed \(error\); the work and its result are unaffected\.$/);
  assert.equal(spansOn(), false);
});

test('a shutdown that takes longer than the flush timeout is not waited for, with a warning', async () => {
  const lines = [];
  configureLogging({ format: 'json', write: (line) => lines.push(JSON.parse(line)) });
  const slow = { export: (_spans, done) => done({ code: 0 }), shutdown: () => new Promise((resolve) => setTimeout(resolve, FLUSH_TIMEOUT_MS + 500)) };
  const configured = await configureExport(ENDPOINT, { createExporter: () => slow });
  await traceEntry('code.deploy', async () => {});
  const started = Date.now();
  await configured.shutdown();
  const took = Date.now() - started;
  assert.ok(took >= FLUSH_TIMEOUT_MS - 50 && took < FLUSH_TIMEOUT_MS + 1000, `${took} ms`);
  assert.match(lines.at(-1).message, /not delivered within 4 s; the work and its result are unaffected/);
});
