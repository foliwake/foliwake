// The link from an operation to its trace (src/observability/trace-link.ts): the template's checks,
// the trace ID an operation, a code deploy and a dashboard job record only while traces are exported,
// the column added to an older table, and the CLI's lines for it.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { InMemorySpanExporter } from '@opentelemetry/sdk-trace-base';

import { Operations } from '../../dist/admin/operations.js';
import { asDeployOperation } from '../../dist/core/code/deploy-operation.js';
import { createExecutor } from '../../dist/core/operations/executor.js';
import { addTraceColumn, openOperationTable } from '../../dist/core/operations/table.js';
import { configureExport } from '../../dist/observability/export.js';
import { configureLogging } from '../../dist/observability/logging.js';
import { TRACE_URL_TEMPLATE_ENV, activeTraceId, traceLink, traceUrlTemplate, traceUrlTemplateProblem } from '../../dist/observability/trace-link.js';
import { traceEntry } from '../../dist/observability/traces.js';
import { operator } from '../core/helpers.js';
import { cliModule } from '../helpers/cli-package.js';

const { traceLines } = await cliModule('render/operation.js');

const ENDPOINT = { OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:4318' };
const JAEGER = 'http://127.0.0.1:16686/trace/{traceId}';
const ID = '4bf92f3577b34da6a3ce929d0e0e4736';

/** Keeps its spans at shutdown (InMemorySpanExporter forgets them then). */
class KeptSpans extends InMemorySpanExporter {
  shutdown() {
    return Promise.resolve();
  }
}

/** Runs `fn` with an in-memory export when `traced`; resolves to its finished spans. */
async function spansOf(traced, fn) {
  if (!traced) {
    await fn();
    return [];
  }
  const exporter = new KeptSpans();
  const configured = await configureExport(ENDPOINT, { createExporter: () => exporter });
  try {
    await fn();
  } finally {
    await configured.shutdown();
  }
  return exporter.getFinishedSpans();
}

const rootOf = (spans, name) => {
  const found = spans.filter((span) => span.name === name);
  assert.equal(found.length, 1, `one ${name} among ${spans.map((span) => span.name).join(', ')}`);
  return found[0];
};

/** Runs `fn` with FOLIWAKE_TRACE_URL_TEMPLATE set in this process (null: unset). */
async function withTemplate(template, fn) {
  const before = process.env[TRACE_URL_TEMPLATE_ENV];
  if (template === null) delete process.env[TRACE_URL_TEMPLATE_ENV];
  else process.env[TRACE_URL_TEMPLATE_ENV] = template;
  try {
    return await fn();
  } finally {
    if (before === undefined) delete process.env[TRACE_URL_TEMPLATE_ENV];
    else process.env[TRACE_URL_TEMPLATE_ENV] = before;
  }
}

let dir;
before(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-trace-link-'));
});
after(async () => {
  configureLogging();
  await rm(dir, { recursive: true, force: true });
});

test('template: http or https, {traceId} exactly once outside the host, no other placeholder, space or credentials', () => {
  for (const good of [JAEGER, 'https://grafana.example.com/explore?left=%5B%22tempo%22,%22{traceId}%22%5D', 'https://ui.honeycomb.io/team/trace?trace_id={traceId}', 'http://localhost:16686/trace/{traceId}#top']) {
    assert.equal(traceUrlTemplateProblem(good), null, good);
  }
  const bad = {
    'http://127.0.0.1:16686/trace/': /exactly once/,
    'http://127.0.0.1:16686/trace/{traceId}/{traceId}': /exactly once/,
    'http://127.0.0.1:16686/{operation}/{traceId}': /only placeholder/,
    'http://127.0.0.1:16686/trace/{traceid}': /exactly once/,
    'http://{traceId}.jaeger.example.com/': /host/,
    'ftp://jaeger.example.com/{traceId}': /http or https/,
    'javascript:alert(1)//{traceId}': /http or https/,
    'file:///tmp/{traceId}': /http or https/,
    '/trace/{traceId}': /not a URL/,
    'https://user:secret@jaeger.example.com/trace/{traceId}': /user name or password/,
    ' http://127.0.0.1:16686/trace/{traceId}': /spaces/,
  };
  for (const [template, problem] of Object.entries(bad)) assert.match(String(traceUrlTemplateProblem(template)), problem, template);
});

test('the template of the environment: unset or empty is none; an invalid one is not used, with one warning that does not print it', () => {
  const lines = [];
  configureLogging({ format: 'json', write: (line) => lines.push(JSON.parse(line)) });
  assert.equal(traceUrlTemplate({}), null);
  assert.equal(traceUrlTemplate({ [TRACE_URL_TEMPLATE_ENV]: '' }), null);
  assert.equal(traceUrlTemplate({ [TRACE_URL_TEMPLATE_ENV]: JAEGER }), JAEGER);
  assert.deepEqual(lines, []);
  const invalid = 'https://user:hunter2@jaeger.example.com/trace/{traceId}';
  assert.equal(traceUrlTemplate({ [TRACE_URL_TEMPLATE_ENV]: invalid }), null);
  assert.equal(traceUrlTemplate({ [TRACE_URL_TEMPLATE_ENV]: invalid }), null);
  assert.equal(lines.length, 1, 'one warning per value');
  assert.equal(lines[0].level, 'warning');
  assert.match(lines[0].message, /FOLIWAKE_TRACE_URL_TEMPLATE is not used: it must not hold a user name or password/);
  assert.doesNotMatch(JSON.stringify(lines), /hunter2|jaeger\.example\.com/);
  configureLogging();
});

test('a trace link: the ID with its address when a template is set; nothing for what is not a trace ID', () => {
  assert.deepEqual(traceLink(ID, {}), { id: ID });
  assert.deepEqual(traceLink(ID, { [TRACE_URL_TEMPLATE_ENV]: JAEGER }), { id: ID, url: `http://127.0.0.1:16686/trace/${ID}` });
  assert.deepEqual(traceLink(ID, { [TRACE_URL_TEMPLATE_ENV]: 'ftp://x/{traceId}' }), { id: ID }, 'an invalid template gives no address');
  for (const value of [null, undefined, '', '0'.repeat(32), ID.toUpperCase(), `${ID}0`, `../${ID.slice(3)}`]) assert.equal(traceLink(value, { [TRACE_URL_TEMPLATE_ENV]: JAEGER }), null, String(value));
});

/** An executor operation run to its end, traced or not: its row as `operation get` reads it, and the spans. */
async function executorRun(traced, name) {
  const dbPath = path.join(dir, `${name}.sqlite`);
  const site = { id: 'acme', org: 'acme-org', privateValues: { words: [] } };
  const runtime = { logDetail: () => {}, sites: async () => [site], siteSettings: async () => ({ id: 'acme', dbPath, stateDir: dir, lockWaitMs: 2000 }) };
  let seen = 'not run';
  const executor = createExecutor({
    handlers: {
      unpublish: async () => {
        seen = activeTraceId();
        return { outcome: { state: 'succeeded' } };
      },
    },
  });
  let accepted;
  const spans = await spansOf(traced, async () => {
    accepted = await traceEntry('unpublish', () => executor.submit({ runtime, grant: operator, site, kind: 'unpublish', input: { site: 'acme', pages: ['home'] }, idempotencyKey: null }));
    await executor.close();
  });
  const table = await openOperationTable(dbPath);
  try {
    return { spans, seen, accepted, operation: table.get('acme', accepted.id).operation };
  } finally {
    table.close();
  }
}

test('an executor operation records the trace of its own root only while traces are exported', async () => {
  const off = await executorRun(false, 'off');
  assert.equal(off.seen, null);
  assert.equal(off.operation.state, 'succeeded');
  assert.equal('trace' in off.operation, false, 'no trace without the export');
  assert.equal('trace' in off.accepted, false);

  const on = await withTemplate(null, () => executorRun(true, 'on'));
  const root = rootOf(on.spans, 'foliwake.operation.unpublish');
  assert.equal(on.operation.trace.id, root.spanContext().traceId, 'the trace of its own root, not the submitter’s');
  assert.notEqual(on.operation.trace.id, rootOf(on.spans, 'foliwake.unpublish').spanContext().traceId);
  assert.equal(on.seen, on.operation.trace.id);
  assert.deepEqual(on.operation.trace, { id: on.operation.trace.id }, 'no address without a template');
  assert.deepEqual(on.accepted.trace, on.operation.trace, 'the submission’s answer carries the trace a later read gives');

  // The address is built as the row is read, from the reading process's template.
  const table = await openOperationTable(path.join(dir, 'on.sqlite'));
  try {
    const read = await withTemplate(JAEGER, () => table.get('acme', on.operation.id).operation);
    assert.deepEqual(read.trace, { id: on.operation.trace.id, url: `http://127.0.0.1:16686/trace/${on.operation.trace.id}` });
    assert.deepEqual(table.list('acme', 1)[0].operation.trace.id, on.operation.trace.id);
  } finally {
    table.close();
  }
});

test('a code deploy records the trace of its caller (the CLI command) only while traces are exported', async () => {
  const site = { id: 'acme', org: 'acme-org', privateValues: { words: [] } };
  const input = { site: 'acme', rev: 'a'.repeat(40), sequence: 1 };
  const deploy = async (operation) => ({ result: 'failed', mode: 'auto', revision: input.rev, codeRelease: null, previewRelease: null, expect: null, siteRelease: null, previousSiteRelease: null, code: 'DEPLOY_FAILED', reason: 'a check failed', gates: [], rebuild: null, release: null, at: new Date().toISOString(), operation });
  const run = async (traced) => {
    const dbPath = path.join(dir, `deploy-${traced}.sqlite`);
    let answer;
    const spans = await spansOf(traced, async () => {
      answer = await traceEntry('code.deploy', () => asDeployOperation(dbPath, site, operator, input, deploy, { steps: ['codePrepare'] }));
    });
    const table = await openOperationTable(dbPath);
    try {
      return { spans, operation: table.get('acme', answer.operation).operation };
    } finally {
      table.close();
    }
  };
  const off = await run(false);
  assert.equal(off.operation.state, 'failed');
  assert.equal(off.operation.trace, undefined);
  const on = await withTemplate(null, () => run(true));
  assert.deepEqual(on.operation.trace, { id: rootOf(on.spans, 'foliwake.code.deploy').spanContext().traceId });
});

test('a dashboard preview or publication records its trace only while traces are exported', async () => {
  const SITE = { id: 's', codeRoot: dir, stateDir: path.join(dir, 'state'), contentRoot: path.join(dir, 'content'), store: { bucket: 'b', endpoint: 'http://127.0.0.1:9' }, cache: {}, sources: [] };
  const result = { result: { operationId: `op_${'c'.repeat(32)}`, kind: 'preview', state: 'committed', generation: 2, siteRelease: `sr_${'b'.repeat(32)}` }, inputs: {}, warnings: [] };
  const settled = async (job) => {
    for (const deadline = Date.now() + 5000; job.state === 'running'; ) {
      if (Date.now() > deadline) throw new Error(`job still running: ${JSON.stringify(job)}`);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  };
  const run = async (traced) => {
    const ops = new Operations({ env: {}, currentConfigDigest: async () => null, contentOperation: async () => result });
    let job;
    const spans = await spansOf(traced, async () => {
      job = ops.startPreview(SITE, { pages: null, syncFirst: [], registry: null });
      await settled(job);
    });
    return { spans, job };
  };
  configureLogging({ write: () => {} }); // the fake site's settings cannot be read for scrubbing: a warning
  try {
    const off = await run(false);
    assert.equal(off.job.state, 'succeeded', JSON.stringify(off.job));
    assert.equal(off.job.trace, null);
    const on = await withTemplate(JAEGER, () => run(true));
    const id = rootOf(on.spans, 'foliwake.admin.preview').spanContext().traceId;
    await withTemplate(JAEGER, () => assert.deepEqual(on.job.trace, { id, url: `http://127.0.0.1:16686/trace/${id}` }));
    // Only the ID is kept: the address follows the template at each read, also in the JSON the dashboard gets.
    await withTemplate('https://tempo.example.test/t/{traceId}', () => {
      assert.deepEqual(JSON.parse(JSON.stringify(on.job)).trace, { id, url: `https://tempo.example.test/t/${id}` });
    });
    await withTemplate(null, () => assert.deepEqual(on.job.trace, { id }));
  } finally {
    configureLogging();
  }
});

const OLD_SCHEMA = `CREATE TABLE core_operations (id TEXT PRIMARY KEY, kind TEXT NOT NULL, org TEXT NOT NULL, site TEXT NOT NULL, state TEXT NOT NULL,
  stage TEXT, steps TEXT, cancellable INTEGER NOT NULL DEFAULT 0, cancel_requested INTEGER NOT NULL DEFAULT 0, delivery TEXT, result TEXT, warnings TEXT,
  error TEXT, input TEXT NOT NULL, principal TEXT NOT NULL, idempotency_key TEXT, request_hash TEXT NOT NULL, claim_generation INTEGER NOT NULL DEFAULT 0,
  owner_host TEXT, owner_pid INTEGER, owner_start INTEGER, lease_until INTEGER NOT NULL, started_at TEXT NOT NULL, finished_at TEXT);
CREATE UNIQUE INDEX core_operations_retry ON core_operations (site, kind, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX core_operations_site ON core_operations (site, started_at);
CREATE TABLE core_operation_links (operation_id TEXT NOT NULL, kind TEXT NOT NULL, ref TEXT NOT NULL, PRIMARY KEY (operation_id, kind, ref));`;

/** A state database with the operations tables as they were before trace IDs (the schema of 8dc366e), and one row. */
async function oldTable(dbPath, id) {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec(OLD_SCHEMA);
  const insert = `INSERT INTO core_operations (id, kind, org, site, state, input, principal, request_hash, lease_until, started_at)
    VALUES (?, 'sync', 'o', 'acme', 'succeeded', '{}', 'x', 'x', 0, ?)`;
  db.prepare(insert).run(id, new Date().toISOString());
  return db;
}

/** How many trace_id columns the operations table of `dbPath` has. */
async function traceColumns(dbPath) {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(dbPath);
  try {
    return db.prepare('PRAGMA table_info(core_operations)').all().filter((column) => column.name === 'trace_id').length;
  } finally {
    db.close();
  }
}

test('an operations table from before trace IDs gets the column; its rows read as before', async () => {
  const dbPath = path.join(dir, 'old.sqlite');
  const id = `co_${'e'.repeat(32)}`;
  (await oldTable(dbPath, id)).close();
  const table = await openOperationTable(dbPath);
  try {
    assert.equal(table.get('acme', id).operation.trace, undefined);
    assert.deepEqual(table.recordTrace(id, ID), { id: ID });
    assert.deepEqual(table.recordTrace(id, 'f'.repeat(32)), { id: ID }, 'the first trace recorded stays');
    assert.deepEqual(table.get('acme', id).operation.trace, { id: ID });
  } finally {
    table.close();
  }
});

test('two openers of an older table, one after the other: the first adds the column, the second finds it', async () => {
  const dbPath = path.join(dir, 'sequence.sqlite');
  const id = `co_${'d'.repeat(32)}`;
  (await oldTable(dbPath, id)).close();
  for (let opener = 1; opener <= 2; opener += 1) {
    const table = await openOperationTable(dbPath);
    try {
      assert.equal(table.get('acme', id).operation.trace, undefined);
    } finally {
      table.close();
    }
  }
  assert.equal(await traceColumns(dbPath), 1);
});

test('another process adds the column between the check and the ALTER: the duplicate column is handled, the column exists once', async () => {
  const dbPath = path.join(dir, 'between.sqlite');
  const ours = await oldTable(dbPath, `co_${'c'.repeat(32)}`);
  try {
    // Ours found the column missing (as openOperationTable checks); then another connection adds it.
    const { DatabaseSync } = await import('node:sqlite');
    const other = new DatabaseSync(dbPath);
    other.exec('ALTER TABLE core_operations ADD COLUMN trace_id TEXT');
    other.close();
    // Ours now runs the ALTER it decided on: SQLite refuses it as a duplicate column, and that is done.
    assert.throws(() => ours.exec('ALTER TABLE core_operations ADD COLUMN trace_id TEXT'), /duplicate column name: trace_id/);
    assert.doesNotThrow(() => addTraceColumn(ours));
  } finally {
    ours.close();
  }
  assert.equal(await traceColumns(dbPath), 1);
});

test('the CLI: `trace: <id>`, and `trace URL: <address>` when the template is set; nothing without a trace', () => {
  assert.deepEqual(traceLines(undefined), []);
  assert.deepEqual(traceLines({ id: ID }), [`  trace: ${ID}`]);
  assert.deepEqual(traceLines({ id: ID, url: `http://127.0.0.1:16686/trace/${ID}` }), [`  trace: ${ID}`, `  trace URL: http://127.0.0.1:16686/trace/${ID}`]);
});
