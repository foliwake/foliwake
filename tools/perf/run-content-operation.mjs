#!/usr/bin/env node
// Runs ONE content operation exactly as the integration worker's engine does it
// (runContentOperation: pinned content root, stale-source and path guards, the
// publisher's binding/capability checks, then the publisher), in its own process,
// and reports times without changing the operation (MEASUREMENT ONLY):
//
//   node tools/perf/run-content-operation.mjs --config <file> --site <id> --kind preview|publish
//        --pages <file with a JSON array> [--expect <sr_…>] --out <report.json>
//
// The report: the #36 phase timings (when this engine has them), the wall time from
// the call to the publisher operation's first progress event (= its creation: the
// "pre-publisher" interval), the publisher's own state history (requested → prepared →
// commit_pending → committed …) and the result state. Phase names and numbers only.
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const { values } = parseArgs({ options: { config: { type: 'string' }, site: { type: 'string' }, kind: { type: 'string' }, pages: { type: 'string' }, expect: { type: 'string' }, out: { type: 'string' } } });
const { runContentOperation } = await import(`${REPO}/dist/operations/content-operation.js`);
const { loadProjectConfig } = await import(`${REPO}/dist/sites/config.js`);
const { openDatabase } = await import(`${REPO}/dist/publish/db.js`);
const timings = await import(`${REPO}/dist/observability/timings.js`);

const loaded = await loadProjectConfig({ file: values.config, env: process.env });
const site = loaded.sites.get(values.site);
const pages = JSON.parse(await readFile(values.pages, 'utf8'));
const events = [];
const start = performance.now();
const startedAt = Date.now();
const request = {
  kind: values.kind,
  pages,
  requestedBy: 'perf',
  onProgress: (e) => events.push({ stage: e.stage, ms: Math.round(performance.now() - start), operationId: e.operationId }),
  ...(values.kind === 'publish' ? { expect: { preview: values.expect }, wait: false } : {}),
};
let report = null;
let outcome;
let error = null;
try {
  outcome = await timings.withTimings(`content.${values.kind}`, () => runContentOperation(site, request), (r) => {
    report = r;
  });
} catch (e) {
  error = e?.code ?? 'error';
}
const wallMs = Math.round(performance.now() - start);
const operationId = events[0]?.operationId ?? outcome?.result?.operationId ?? null;
let history = [];
if (operationId) {
  const db = openDatabase(site.dbPath);
  try {
    history = db.history(operationId).map((h) => ({ state: h.state, ms: Date.parse(h.at) - startedAt }));
  } finally {
    db.close();
  }
}
const result = outcome?.result ? { state: outcome.result.state, code: outcome.result.code ?? null, siteRelease: outcome.result.siteRelease ?? null } : null;
await writeFile(values.out, `${JSON.stringify({ wallMs, prePublisherMs: events[0]?.ms ?? null, events: events.map(({ operationId: _o, ...e }) => e), history, result, error, report }, null, 2)}\n`);
if (error || !result || !['done', 'committed'].includes(result.state)) {
  process.stderr.write(`operation ended ${error ?? `${result?.state} ${result?.code ?? ''}`}\n`);
  process.exit(1);
}
