// Trace spans of a real code deploy against the local SeaweedFS: in this process through core (an
// in-memory exporter), and through the CLI to a local OTLP/HTTP receiver, which gets every span
// before the command exits; without the environment the CLI loads no OpenTelemetry module.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { InMemorySpanExporter } from '@opentelemetry/sdk-trace-base';

import { createCliRuntime } from '../../dist/cli/core-runtime.js';
import { closeCore, createOperatorCaller } from '../../dist/core/index.js';
import { ATTRIBUTE_KEYS } from '../../dist/observability/attributes.js';
import { configureExport } from '../../dist/observability/export.js';
import { codePrepareThroughCore } from '../helpers/core-sync.js';
import { PROJECT_ROOT } from '../integration/helpers.js';
import { commitCode } from '../publish/helpers.js';
import { makeProject } from '../publish/sites-helpers.js';
import { deleteTestBucket } from '../store/helpers.js';
import { otlpReceiver } from './otlp-receiver.js';
import { openTelemetryModules, writeResolveHook } from './resolve-hook.js';

const CLI = path.join(PROJECT_ROOT, 'src/cli/foliwake.js');
const STEPS = ['deploy.code-prepare', 'deploy.live-check', 'deploy.rebuild', 'deploy.review', 'deploy.release'];
/** The local SeaweedFS's test values (config/seaweedfs/s3.json). */
const STORE_WORDS = ['127.0.0.1:8333', 'foliwake-local-access', 'foliwake-local-secret'];

class KeptSpans extends InMemorySpanExporter {
  shutdown() {
    return Promise.resolve();
  }
}

const reachable = await fetch('http://127.0.0.1:8333', { signal: AbortSignal.timeout(1500) }).then(() => true, () => false);
const skip = process.env.FOLIWAKE_SKIP_STORE === '1' || !reachable ? 'local SeaweedFS not reachable or FOLIWAKE_SKIP_STORE=1' : false;

/** Runs the CLI without blocking this process (the receiver answers in it). */
function cli(args, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

const attributesOf = (span) => Object.fromEntries((span.attributes ?? []).map(({ key, value }) => [key, Object.values(value)[0]]));

describe('trace spans of a code deploy (SeaweedFS)', { skip }, () => {
  let project;
  let privateWords;
  let sequence = 100;
  const env = { ...process.env, FOLIWAKE_SETTLE_DELAY_MS: '20', OTEL_EXPORTER_OTLP_ENDPOINT: '' };
  const newCode = (marker) => {
    const codeRoot = project.site('a').codeRoot;
    execFileSync('sh', ['-c', 'printf "\\n/* %s */\\n" "$1" >> "$2"', 'sh', marker, path.join(codeRoot, 'styles', 'styles.css')]);
    return commitCode(codeRoot, marker);
  };

  before(async () => {
    project = await makeProject({ ids: ['a'] });
    assert.equal((await codePrepareThroughCore({ configFile: project.file, site: 'a' })).code, 0);
    assert.equal(spawnSync(process.execPath, [CLI, 'publish', 'help', '--config', project.file, '--site', 'a', '--json'], { encoding: 'utf8', env }).status, 0);
    const config = JSON.parse(await readFile(project.file, 'utf8'));
    privateWords = [project.root, config.sites[0].storage.bucket, ...STORE_WORDS];
  });

  after(async () => {
    if (!project) return;
    await deleteTestBucket(project.site('a').store).catch(() => {});
    await project.cleanup();
  });

  test('through core: code.deploy > its steps, with store requests and the pages built; only allow-listed attributes, no private value', async () => {
    const sha = newCode('traced in process');
    const exporter = new KeptSpans();
    const configured = await configureExport({ OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:9' }, { createExporter: () => exporter });
    const runtime = createCliRuntime({ configFile: project.file, contentFolder: null, debug: false });
    let answer;
    try {
      answer = await createOperatorCaller(runtime).code.deploy({ site: 'a', rev: sha, sequence: (sequence += 1) });
    } finally {
      await closeCore(runtime);
      await configured.shutdown();
    }
    assert.equal(answer.result, 'released', JSON.stringify(answer));
    const spans = exporter.getFinishedSpans();
    const byId = new Map(spans.map((span) => [span.spanContext().spanId, span]));
    const root = spans.find((span) => span.name === 'foliwake.code.deploy');
    assert.ok(root && !root.parentSpanContext, 'the mutation is the root of the trace');
    const deploy = spans.filter((span) => span.name === 'code.deploy');
    assert.equal(deploy.length, 1);
    assert.equal(deploy[0].parentSpanContext.spanId, root.spanContext().spanId);
    const steps = spans.filter((span) => span.parentSpanContext?.spanId === deploy[0].spanContext().spanId).map((span) => span.name);
    assert.deepEqual(steps.filter((name) => name.startsWith('deploy.')).sort(), [...STEPS].sort());
    assert.ok(deploy[0].attributes['foliwake.store.requests'] > 0, JSON.stringify(deploy[0].attributes));
    assert.equal(deploy[0].attributes['foliwake.pages.built'], answer.timings.pagesBuilt);
    assert.ok(answer.timings.pagesBuilt >= 1);
    assert.equal(spans.filter((span) => /^store\.(get|put|head|delete|other)/.test(span.name)).length, 0, 'no span per store request by default');
    for (const span of spans) {
      assert.equal(span.spanContext().traceId, root.spanContext().traceId);
      if (span !== root) assert.ok(byId.has(span.parentSpanContext.spanId), `${span.name}: its parent was recorded`);
      for (const key of Object.keys(span.attributes)) assert.ok(ATTRIBUTE_KEYS.has(key), `${span.name}: ${key}`);
      const text = JSON.stringify([span.name, span.attributes, span.status, span.events]);
      for (const word of privateWords) assert.ok(!text.includes(word), `${span.name} holds no ${word}`);
    }
  });

  test('through the CLI: every span reaches the collector before the command exits; output and exit status as without traces', async () => {
    const sha = newCode('traced through the CLI');
    const collector = await otlpReceiver();
    let run;
    try {
      run = await cli(['code', 'deploy', '--rev', sha, '--sequence', String((sequence += 1)), '--config', project.file, '--site', 'a', '--json'], { ...env, OTEL_EXPORTER_OTLP_ENDPOINT: collector.url, FOLIWAKE_ENVIRONMENT: 'test' });
    } finally {
      await collector.close();
    }
    assert.equal(run.status, 0, run.stderr);
    const answer = JSON.parse(run.stdout);
    assert.equal(answer.result, 'released');
    const spans = collector.spans;
    const ids = new Set(spans.map((span) => span.spanId));
    const roots = spans.filter((span) => !span.parentSpanId);
    assert.deepEqual(roots.map((span) => span.name), ['foliwake.code.deploy'], 'the command is the one root');
    for (const span of spans) {
      assert.equal(span.traceId, roots[0].traceId);
      if (span.parentSpanId) assert.ok(ids.has(span.parentSpanId), `${span.name}: its parent was delivered`);
      for (const key of Object.keys(attributesOf(span))) assert.ok(ATTRIBUTE_KEYS.has(key), `${span.name}: ${key}`);
      const text = JSON.stringify([span.name, span.attributes, span.status]);
      for (const word of privateWords) assert.ok(!text.includes(word), `${span.name} holds no ${word}`);
    }
    const deploy = spans.find((span) => span.name === 'code.deploy');
    assert.equal(deploy.parentSpanId, roots[0].spanId);
    assert.deepEqual(spans.filter((span) => span.parentSpanId === deploy.spanId && span.name.startsWith('deploy.')).map((span) => span.name).sort(), [...STEPS].sort());
    assert.equal(Number(attributesOf(deploy)['foliwake.pages.built']), answer.timings.pagesBuilt);
    const resource = attributesOf(spans[0].resource);
    assert.equal(resource['service.name'], 'foliwake');
    assert.equal(resource['deployment.environment.name'], 'test');
    // The receiver saw them all before the exit: nothing is sent after it, and stderr holds no export warning.
    assert.doesNotMatch(run.stderr, /Traces/);
  });

  test('a collector that cannot be reached changes neither the output nor the exit status', async () => {
    const plain = spawnSync(process.execPath, [CLI, 'site', 'status', '--config', project.file, '--site', 'a', '--json'], { encoding: 'utf8', env });
    const traced = await cli(['site', 'status', '--config', project.file, '--site', 'a', '--json'], { ...env, OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:9' });
    assert.equal(traced.status, plain.status);
    assert.deepEqual(JSON.parse(traced.stdout), JSON.parse(plain.stdout));
  });

  test('without the environment the CLI loads no OpenTelemetry module', async () => {
    const hook = path.join(project.root, 'record-resolve.mjs');
    const seen = path.join(project.root, 'resolved.json');
    await writeResolveHook(hook, seen);
    const sha = newCode('not traced');
    const run = spawnSync(process.execPath, ['--import', hook, CLI, 'code', 'deploy', '--rev', sha, '--sequence', String((sequence += 1)), '--config', project.file, '--site', 'a', '--json'], { encoding: 'utf8', env });
    assert.equal(run.status, 0, run.stderr);
    const urls = JSON.parse(await readFile(seen, 'utf8'));
    assert.ok(urls.some((url) => url.endsWith('/dist/observability/export.js')), 'the hook saw the engine load');
    assert.deepEqual(openTelemetryModules(urls), []);
  });
});
