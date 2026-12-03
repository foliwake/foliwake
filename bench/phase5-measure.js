#!/usr/bin/env node
// Measurements on the local stack: generation time, one-page
// publish latency (command accepted → confirmed commit), visibility through
// Varnish, rollback and code promotion time, JS/CSS payload. Uses a disposable
// workspace, a foliwake-test-bench-* bucket on the local SeaweedFS and a
// private Varnish container; prints JSON and a Markdown summary.
//
//   node bench/phase5-measure.js [--samples 20]
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { promisify } from 'node:util';
import { gzipSync } from 'node:zlib';

import sharp from 'sharp';

import { createVarnishPurger } from '../dist/cdn/varnish.js';
import { buildSite } from '../dist/content/index.js';
import { startOrigin } from '@foliwake/origin/server';
import { createPublisher } from '../dist/publish/index.js';
import { loadPublishConfig } from '../dist/shared/config.js';
import { createS3Store, ensureBucket } from '../dist/store/index.js';
import { createWorkspace } from '../test/integration/helpers.js';
import { startVarnish } from '../test/helpers/varnish.js';
import { deleteTestBucket } from '../test/store/helpers.js';

const args = process.argv.slice(2);
const SAMPLES = Number(args[args.indexOf('--samples') + 1]) || 20;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function stats(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const at = (q) => sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)];
  return { n: sorted.length, min: sorted[0], p50: at(0.5), p95: at(0.95), max: sorted.at(-1) };
}
const round = (s) => Object.fromEntries(Object.entries(s).map(([k, v]) => [k, k === 'n' ? v : Math.round(v * 10) / 10]));

async function time(fn) {
  const start = performance.now();
  const result = await fn();
  return { ms: performance.now() - start, result };
}

async function environment() {
  const run = promisify(execFile);
  const docker = async (image) => {
    try {
      return (await run('docker', ['image', 'inspect', image, '--format', '{{.Id}}'])).stdout.trim().slice(7, 19);
    } catch {
      return 'not present';
    }
  };
  return {
    date: new Date().toISOString(),
    node: process.version,
    os: `${os.type()} ${os.release()} ${os.arch()}`,
    cpu: `${os.cpus()[0]?.model} × ${os.cpus().length}`,
    memoryGiB: Math.round(os.totalmem() / 2 ** 30),
    sharp: sharp.versions.sharp,
    libvips: sharp.versions.vips,
    seaweedfs: `chrislusf/seaweedfs:4.48 (${await docker('chrislusf/seaweedfs:4.48')})`,
    varnish: `varnish:9.0.4 (${await docker('varnish:9.0.4')})`,
  };
}

async function main() {
  const env = await environment();
  const workspace = await createWorkspace();
  const config = { ...loadPublishConfig({ cwd: workspace.cwd }).store, bucket: `foliwake-test-bench-${randomBytes(4).toString('hex')}` };
  const store = createS3Store(config);
  await ensureBucket(store);
  const results = { environment: env, samples: SAMPLES };
  let varnish;
  let origin;
  let publisher;
  try {
    // Generation: the three demo pages, and 200 independent pages.
    const demo = [];
    for (let i = 0; i < SAMPLES; i++) demo.push((await time(() => buildSite({ cwd: workspace.cwd }))).ms);
    results.generationDemo3Pages = round(stats(demo));
    await mkdir(workspace.file('content/bulk'), { recursive: true });
    for (let i = 0; i < 200; i++) {
      await workspace.write(`content/bulk/p${i}.md`, `---\nid: bulk-${i}\npath: /bulk/p${i}\ntitle: Page ${i}\n---\n\n# Page ${i}\n\nParagraph ${i} with [a link](/).\n`);
    }
    const bulk = [];
    for (let i = 0; i < Math.min(SAMPLES, 5); i++) bulk.push((await time(() => buildSite({ cwd: workspace.cwd }))).ms);
    results.generation203Pages = round(stats(bulk));

    // Publisher on the real store, purging a real Varnish in front of the origin.
    origin = await startOrigin({ store, site: 'bench', channel: 'live', port: 0, log() {} });
    varnish = await startVarnish({ backendPort: origin.address().port });
    const purger = createVarnishPurger({ endpoint: varnish.endpoint, token: varnish.token });
    publisher = await createPublisher({ store, dbPath: path.join(workspace.cwd, '.foliwake', 'bench.sqlite'), cwd: workspace.cwd, site: 'bench', settleDelayMs: 2000, purger });
    await publisher.init({ requestedBy: 'bench' });
    const first = await publisher.publish({ pages: ['home', 'questions', 'help'], requestedBy: 'bench' });
    await publisher.runInvalidations({ wait: true });
    const firstRelease = first.siteRelease;
    await varnish.waitForProbe();

    // One-page publish: command accepted → confirmed commit; then visible through Varnish.
    const commits = [];
    const visible = [];
    let lastRelease;
    for (let i = 0; i < SAMPLES; i++) {
      await fetch(`${varnish.endpoint}/questions`).then((r) => r.arrayBuffer()); // warm
      const marker = `Bench edit ${i} ${randomBytes(3).toString('hex')}`;
      const text = await workspace.read('content/questions.md');
      await workspace.write('content/questions.md', text.replace(/(# Questions)(.*)\n/, `$1 — ${marker}\n`));
      const start = performance.now();
      const result = await publisher.publish({ pages: ['questions'], requestedBy: 'bench' });
      commits.push(performance.now() - start);
      if (result.state !== 'committed') throw new Error(`publish ${i}: ${JSON.stringify(result)}`);
      lastRelease = result.siteRelease;
      for (;;) {
        const body = await fetch(`${varnish.endpoint}/questions`).then((r) => r.text());
        if (body.includes(marker)) break;
        if (performance.now() - start > 30000) throw new Error('not visible within 30 s');
        await sleep(5);
      }
      visible.push(performance.now() - start);
    }
    results.publishOnePageToCommit = round(stats(commits));
    results.publishOnePageVisibleThroughVarnish = round(stats(visible));
    const finalPurge = await time(() => publisher.runInvalidations({ wait: true }));
    results.finalPurgeDrainAfterLastPublish = { ms: Math.round(finalPurge.ms), settleDelayMs: 2000 };

    // Full rollback and code promotion (all-HTML purge).
    // Alternates between the first and the last published release, so every
    // sample changes live (a no-op rollback would not be a fair sample).
    const rollbacks = [];
    for (let i = 0; i < Math.min(SAMPLES, 10); i++) {
      const to = i % 2 === 0 ? firstRelease : lastRelease;
      const { ms, result } = await time(() => publisher.rollback({ to, requestedBy: 'bench' }));
      if (result.state !== 'committed') throw new Error(`rollback ${i}: ${JSON.stringify(result)}`);
      rollbacks.push(ms);
    }
    results.fullRollbackToCommit = round(stats(rollbacks));
    await workspace.write('styles/styles.css', `${await workspace.read('styles/styles.css')}\n/* bench */\n`);
    await workspace.commit('bench code');
    const prepare = await time(() => publisher.prepareCode({ requestedBy: 'bench' }));
    const promote = await time(() => publisher.promoteCode({ codeRelease: prepare.result.codeRelease, requestedBy: 'bench' }));
    if (promote.result.state !== 'committed') throw new Error(`promote: ${JSON.stringify(promote.result)}`);
    results.codePrepare = { ms: Math.round(prepare.ms) };
    results.codePromoteToCommit = { ms: Math.round(promote.ms) };

    // JS/CSS payload per page (from the code release), raw and gzip.
    const status = await publisher.status();
    const cd = status.live.code_release;
    const record = JSON.parse((await store.get(`code-releases/${cd}.json`)).body.toString('utf8'));
    const sizeOf = async (file) => {
      const bytes = (await store.get(`code/${cd}/${file}`)).body;
      return { raw: bytes.length, gzip: gzipSync(bytes).length };
    };
    const shared = ['styles/styles.css', 'scripts/components.js', 'components/components.json'];
    const perPage = { home: [...shared, 'components/hero/hero.css'], questions: [...shared, 'components/accordion/accordion.css', 'components/accordion/accordion.js'] };
    results.payload = {};
    for (const [pageId, files] of Object.entries(perPage)) {
      let raw = 0;
      let gzip = 0;
      for (const file of files) {
        const s = await sizeOf(file);
        raw += s.raw;
        gzip += s.gzip;
      }
      results.payload[pageId] = { files: files.length, rawBytes: raw, gzipBytes: gzip };
    }
    results.payload.codeReleaseFiles = Object.keys(record.files).length;
  } finally {
    publisher?.close();
    await varnish?.remove();
    if (origin) await new Promise((resolve) => origin.close(resolve));
    await deleteTestBucket(config).catch(() => {});
    await workspace.remove();
  }
  return results;
}

const results = await main();
console.log(JSON.stringify(results, null, 2));
const row = (label, s) => `| ${label} | ${s.n} | ${s.p50} | ${s.p95} | ${s.max} |`;
console.log(['', '| Measurement (ms) | n | p50 | p95 | max |', '|---|---|---|---|---|',
  row('Generate 3 demo pages', results.generationDemo3Pages),
  row('Generate 203 pages', results.generation203Pages),
  row('Publish one page: accepted → committed', results.publishOnePageToCommit),
  row('Publish one page: visible through Varnish', results.publishOnePageVisibleThroughVarnish),
  row('Full rollback: accepted → committed', results.fullRollbackToCommit),
].join('\n'));
