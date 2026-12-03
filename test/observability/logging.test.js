// Logging (src/observability/logging.ts, sinks.ts, context.ts): records carry the
// current context's identifiers; the site scrubber and LogTape redaction clean
// them; the debug detail is off until enabled and unscrubbed; formats by terminal/--json.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, test } from 'node:test';

import { withContext } from '../../dist/observability/context.js';
import { configureExport } from '../../dist/observability/export.js';
import { reportError } from '../../dist/observability/errors.js';
import { configureLogging, detailLog, log, logFormat } from '../../dist/observability/logging.js';
import { withTimings } from '../../dist/observability/timings.js';

const BUCKET = 'fake-bucket-7d3e';
const ENDPOINT = 'https://s3.fake-endpoint-7d3e.example';
const ACCESS_KEY = 'fake-access-key-7d3e';
const PRIVATE = { codeRoot: '/srv/sites/acme', stateDir: '/srv/sites/acme/.foliwake', roots: ['/srv/content/acme'], words: [BUCKET, ENDPOINT, ACCESS_KEY, null] };
const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U';

function capture(format = 'json') {
  const lines = [];
  configureLogging({ format, write: (line) => lines.push(line) });
  return { lines, records: () => lines.map((line) => JSON.parse(line)) };
}

after(() => configureLogging());

test('a record carries the fields of the current context, nested contexts merged, as JSON Lines', () => {
  const { lines, records } = capture();
  withContext({ site: 'acme', operation: 'co_0123abcd' }, () => {
    withContext({ release: 'sr_4567ef' }, () => log('publish').info`published ${'p1'}`);
  });
  log('publish').info`outside`;
  assert.ok(lines.every((line) => line.endsWith('\n') && !line.slice(0, -1).includes('\n')), 'one line per record');
  const [inside, outside] = records();
  assert.equal(inside.logger, 'foliwake.publish');
  assert.equal(inside.level, 'info');
  assert.equal(inside.message, 'published p1');
  assert.deepEqual(inside.properties, { site: 'acme', operation: 'co_0123abcd', release: 'sr_4567ef' });
  assert.deepEqual(outside.properties, {});
});

test('context values are IDs only: anything else is recorded as "invalid"', () => {
  const { records } = capture();
  withContext({ site: 'https://bucket.example/x?y', job: 'job_1' }, () => log('admin').warn`x`);
  assert.deepEqual(records()[0].properties, { site: 'invalid', job: 'job_1' });
});

test("the site scrubber removes the context site's bucket, endpoint, keys and every absolute path, also inside errors", () => {
  const { lines } = capture();
  const error = new Error(`PUT ${ENDPOINT}/${BUCKET}/x failed for ${ACCESS_KEY} in /srv/sites/acme/.foliwake/state.db`);
  withContext({ site: 'acme' }, () => log('store').error(`upload to ${BUCKET} failed: {error}`, { error, target: `${ENDPOINT}/${BUCKET}` }), PRIVATE);
  log('store').warn`a path outside any site: /Users/someone/project/file.txt`; // oss-scan: allow path-redaction test input
  const text = lines.join('');
  for (const secret of [BUCKET, ENDPOINT, ACCESS_KEY, '/srv/sites', '/Users/someone']) assert.ok(!text.includes(secret), `${secret} is scrubbed`);
  assert.match(text, /<hidden>/);
  const [record] = lines.map((line) => JSON.parse(line));
  assert.equal(record.properties.error.name, 'Error');
  assert.match(record.properties.error.stack, /failed for <hidden>/);
});

test('error names and property names are scrubbed too', () => {
  const { lines } = capture();
  const error = Object.assign(new Error('x'), { name: `Missing${BUCKET}` });
  withContext({ site: 'acme' }, () => log('store').error('failed {error}', { error, counts: { [BUCKET]: 1, '/srv/sites/acme/state.db': 2 } }), PRIVATE);
  const text = lines.join('');
  assert.ok(!text.includes(BUCKET) && !text.includes('/srv/sites'), text);
  const [record] = lines.map((line) => JSON.parse(line));
  assert.equal(record.properties.error.name, 'Missing<hidden>');
  assert.deepEqual(Object.keys(record.properties.counts).sort(), ['<hidden>', '<path>']);
});

test("a site whose values are unreadable fails safe: only a tagged template's literal text and the validated context IDs remain", () => {
  const { records } = capture();
  withContext({ site: 'acme', job: 'job_1' }, () => {
    log('admin').error`upload of ${BUCKET} failed: ${new Error(BUCKET)}`;
    log('admin').error('Bucket ' + BUCKET + ' does not exist at ' + ENDPOINT);
    log('admin').error('upload of {what} failed', { what: BUCKET, extra: BUCKET });
    log('admin').error('failed', { site: BUCKET, job: ENDPOINT });
  }, 'unreadable');
  const all = records();
  assert.ok(!JSON.stringify(all).includes(BUCKET) && !JSON.stringify(all).includes('fake-endpoint'), JSON.stringify(all));
  assert.deepEqual(all.map((r) => r.message), ['upload of <withheld> failed: <withheld>', '<withheld message>', '<withheld message>', '<withheld message>']);
  for (const record of all) assert.deepEqual(record.properties, { site: 'acme', job: 'job_1' }, 'identifiers only from the validated context');
});

test('reconfiguring logging keeps the context of work suspended inside withContext()', async () => {
  capture();
  let resume;
  const paused = new Promise((resolve) => (resume = resolve));
  const work = withContext({ site: 'acme', operation: 'co_9' }, async () => {
    await paused;
    log('publish').info`resumed`;
  });
  const { records } = capture();
  resume();
  await work;
  assert.deepEqual(records()[0].properties, { site: 'acme', operation: 'co_9' });
});

test('LogTape redaction is the second layer: secret-named properties are dropped and secret patterns masked', () => {
  const { lines, records } = capture();
  log('auth').info(`token ${JWT} and key AKIAABCDEFGHIJKLMNOP, header Bearer abc.def-123, url https://x.example/o?X-Amz-Signature=deadbeef&a=1`, { secretAccessKey: 'fake-secret-value', count: 2 });
  const text = lines.join('');
  for (const secret of [JWT, 'AKIAABCDEFGHIJKLMNOP', 'abc.def-123', 'deadbeef', 'fake-secret-value']) assert.ok(!text.includes(secret), `${secret} is redacted`);
  assert.deepEqual(records()[0].properties, { count: 2 });
});

test('the text format is the bare message; an error value prints its stack', () => {
  const { lines } = capture('text');
  withContext({ site: 'acme' }, () => log('admin').error`[admin] job job_1 failed: ${new Error('boom')}`);
  assert.match(lines[0], /^\[admin\] job job_1 failed: Error: boom\n {4}at /);
});

test('the debug detail is written only by a runtime that enables it, unscrubbed (it may hold secrets by contract)', () => {
  const { lines } = capture('text');
  const off = detailLog(false);
  const on = detailLog(true);
  withContext({ site: 'acme' }, () => off(`first ${BUCKET} /srv/x`), PRIVATE);
  assert.deepEqual(lines, []);
  withContext({ site: 'acme' }, () => on(`second ${BUCKET} /srv/x`), PRIVATE);
  off('third');
  assert.deepEqual(lines, [`second ${BUCKET} /srv/x\n`], 'one enabled writer does not enable another');
  log('debug-like').debug`below the default level`;
  assert.equal(lines.length, 1, 'other categories log from info up');
});

test('format: text on a terminal, JSON Lines with --json or without a terminal', () => {
  assert.equal(logFormat(['node', 'foliwake', 'site', 'status'], true), 'text');
  assert.equal(logFormat(['node', 'foliwake', 'site', 'status', '--json'], true), 'json');
  assert.equal(logFormat(['node', 'foliwake', 'site', 'status'], false), 'json');
});

test('withContext sets the same IDs as labels of the active timing report', async () => {
  let report;
  await withTimings('demo', async () => withContext({ site: 'acme', operation: 'co_1', branch: 'not a label!' }, async () => {}), (r) => (report = r));
  assert.deepEqual(report.labels, { branch: 'invalid', operation: 'co_1', site: 'acme' });
});

// The export itself (PR 3) is tested in traces.test.js; here only: without its environment, none.
test('the stubs of later PRs do nothing yet; without OTEL_EXPORTER_OTLP_ENDPOINT no export is configured', async () => {
  const { lines } = capture();
  assert.equal(reportError(new Error('x')), undefined);
  assert.equal(await configureExport({}), null);
  assert.equal(await configureExport({ OTEL_EXPORTER_OTLP_ENDPOINT: '' }), null);
  assert.deepEqual(lines, []);
});
