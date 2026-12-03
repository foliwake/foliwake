// How a server command stops on a signal (src/cli/signal-stop.ts): first its work (the spans of work
// still running at the signal are kept), then the traces are flushed, then it exits; a second signal
// while it stops is ignored; a stop that takes too long or fails exits 1, still after the flush.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';

import { InMemorySpanExporter } from '@opentelemetry/sdk-trace-base';

import { stopOnSignals } from '../../dist/cli/signal-stop.js';
import { configureExport, stopExport } from '../../dist/observability/export.js';
import { phase } from '../../dist/observability/timings.js';
import { traceEntry } from '../../dist/observability/traces.js';
import { PROJECT_ROOT } from '../integration/helpers.js';

class KeptSpans extends InMemorySpanExporter {
  shutdown() {
    return Promise.resolve();
  }
}

/** A stop of `signals` with recorded steps; `stop` is the server's own. */
function harness(stop, timeoutMs) {
  const signals = new EventEmitter();
  const steps = [];
  const warnings = [];
  const done = stopOnSignals({
    stop,
    flush: async () => {
      steps.push('flush');
      await stopExport();
    },
    exit: (code) => steps.push(`exit ${code}`),
    warn: (line) => warnings.push(line),
    signals,
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  });
  return { signals, steps, warnings, done };
}

test('SIGTERM with a command in flight: the work finishes, then its spans are flushed, then the process exits 0; a second signal is ignored', async () => {
  const exporter = new KeptSpans();
  await configureExport({ OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:4318' }, { createExporter: () => exporter });
  let finish;
  const unblocked = new Promise((resolve) => (finish = resolve));
  // A command that is running when the signal comes (an integration command, a dashboard job).
  const inFlight = traceEntry('integration.publish', () =>
    phase('content.prepare', async () => {
      await unblocked;
    }),
  );
  let stops = 0;
  const { signals, steps, warnings, done } = harness(async () => {
    stops += 1;
    steps.push('stop');
    finish();
    await inFlight; // the server waits for its work
    steps.push('work done');
  });
  signals.emit('SIGTERM');
  signals.emit('SIGTERM');
  signals.emit('SIGINT');
  await done;
  assert.equal(stops, 1);
  assert.deepEqual(steps, ['stop', 'work done', 'flush', 'exit 0']);
  assert.equal(warnings.length, 2);
  assert.match(warnings[0], /Stopping already/);
  assert.deepEqual(exporter.getFinishedSpans().map((span) => span.name).sort(), ['content.prepare', 'foliwake.integration.publish'], 'the work that finished during the stop was flushed');
});

test('a stop that does not finish in time exits 1 after a warning, and still flushes', async () => {
  // Nothing else keeps this process alive: the stop's own deadline does, until it has passed.
  const { signals, steps, warnings, done } = harness(() => new Promise(() => {}), 50);
  signals.emit('SIGINT');
  await done;
  assert.deepEqual(steps, ['flush', 'exit 1']);
  assert.match(warnings[0], /did not finish within 0.05 s/);
});

test('a stop that fails exits 1 after a warning, and still flushes', async () => {
  const { signals, steps, warnings, done } = harness(async () => {
    throw new Error('the port was gone');
  });
  signals.emit('SIGTERM');
  await done;
  assert.deepEqual(steps, ['flush', 'exit 1']);
  assert.match(warnings[0], /stopping failed: the port was gone/);
});

test('a process whose listener the stop closed, with work that never ends, still reaches the deadline, flushes and exits 1', () => {
  // A real signal in a fresh process kept alive only by its listener, which the stop closes first.
  const script = [
    "const { createServer } = await import('node:net');",
    "const { stopOnSignals } = await import('./dist/cli/signal-stop.js');",
    "const listener = createServer().listen(0, '127.0.0.1');",
    'stopOnSignals({',
    '  stop: () => {',
    '    listener.close();',
    '    return new Promise(() => {});',
    '  },',
    "  flush: async () => process.stdout.write('flushed\\n'),",
    '  exit: (code) => process.exit(code),',
    "  warn: (line) => process.stdout.write(`${line}\\n`),",
    '  timeoutMs: 200,',
    '});',
    "listener.on('listening', () => process.kill(process.pid, 'SIGTERM'));",
  ].join('\n');
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', script], { cwd: PROJECT_ROOT, encoding: 'utf8', timeout: 10_000 });
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout, /did not finish within 0.2 s/);
  assert.match(run.stdout, /flushed/);
});
