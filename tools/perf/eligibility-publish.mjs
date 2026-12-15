#!/usr/bin/env node
// Measured publish-side cost of the eligibility index (MEASUREMENT ONLY; in-memory store, no network):
//
//   node tools/perf/eligibility-publish.mjs [count] [added]      default: 500000 10
//
// A live site whose parent release indexes `count` uniform media names gets one release that adds `added` new
// ones, through the publisher's own eligibility step (dist/publish/eligibility-step.js; run `pnpm build`
// first). Printed: index requests per kind (HEAD: the size checked before every read, a conflict read-back
// included; GET; create-only PUT), their bytes, and the time of the step. A real store adds its latency to each.
import { createHash } from 'node:crypto';

import { buildEligibilityIndex } from '@foliwake/release-formats/eligibility';

import { eligibilitySteps } from '../../dist/publish/eligibility-step.js';
import { forEachBounded } from '../../dist/shared/bounded.js';
import { contentReleaseId, contentReleaseRecord } from '../../dist/publish/records.js';
import { createMemoryStore } from '../../dist/store/memory.js';

const [count = 500000, added = 10] = process.argv.slice(2).map(Number);
const SITE = 'bench';
const hex = (seed) => createHash('sha256').update(seed).digest('hex');
const names = (from, n) => Array.from({ length: n }, (_, i) => `${hex(`media-${from + i}`)}.png`);
const code = `cd_${hex('code')}`;

function countingStore(store) {
  const counts = { heads: 0, reads: 0, readBytes: 0, writes: 0, writeBytes: 0 };
  const isIndex = (key) => key.includes('eligibility/');
  return {
    counts,
    kind: store.kind,
    async get(key) {
      const got = await store.get(key);
      if (key.includes('eligibility/')) {
        counts.reads += 1;
        if (got.status === 'ok') counts.readBytes += got.body.byteLength;
      }
      return got;
    },
    head(key) {
      if (isIndex(key)) counts.heads += 1;
      return store.head(key);
    },
    async getStream(key, options) {
      const opened = await store.getStream(key, options);
      if (isIndex(key)) {
        counts.reads += 1;
        if (opened.status === 'ok') counts.readBytes += opened.size;
      }
      return opened;
    },
    async putCreateOnly(key, bytes, type) {
      if (key.includes('eligibility/')) {
        counts.writes += 1;
        counts.writeBytes += bytes.byteLength;
      }
      return store.putCreateOnly(key, bytes, type);
    },
    putIfMatch: (...args) => store.putIfMatch(...args),
  };
}

const memory = createMemoryStore();
const base = buildEligibilityIndex({ site: SITE, channel: 'live', sets: { code: [code], media: names(0, count) } });
for (const piece of [...base.shards, base.root]) {
  await memory.putCreateOnly(`eligibility/sha256/${piece.digest.slice(7)}`, piece.bytes);
}
const store = countingStore(memory);
const entriesOf = (list) =>
  Object.fromEntries(
    list.map((name, i) => [`/p${i}`, { page_id: `p${i}`, body: 'sha256:00', metadata: {}, media: [`media/${name}`] }]),
  );
const parentContent = contentReleaseRecord({}, 2);
const parentRecord = {
  code_release: code,
  content_release: contentReleaseId(parentContent),
  eligibility: { epoch: 0, root: base.root.digest },
};
const parent = { id: `sr_${hex('parent').slice(0, 32)}`, record: parentRecord, content: parentContent };
const content = contentReleaseRecord(entriesOf(names(count, added)), 2);
const record = { code_release: code, content_release: contentReleaseId(content) };
const core = { store, site: SITE, nowMs: () => Date.now(), readRecord: async () => parentContent };
const { attachEligibility } = eligibilitySteps(core, (items, fn) => forEachBounded(items, 16, fn));

const started = performance.now();
await attachEligibility({}, record, { channel: 'live', parent, content });
const ms = performance.now() - started;
const root = JSON.parse(Buffer.from(base.root.bytes).toString('utf8'));
const kib = (bytes) => `${(bytes / 1024).toFixed(1)} KiB`;
console.log(`base: ${count} media, ${root.sets.media.bits} bits, root ${kib(base.root.bytes.length)}`);
console.log(`release adding ${added}: field ${JSON.stringify(record.eligibility)}`);
console.log(`  index size requests (HEAD): ${store.counts.heads}`);
console.log(`  index reads (GET): ${store.counts.reads} (${kib(store.counts.readBytes)})`);
console.log(`  index writes (create-only PUT): ${store.counts.writes} (${kib(store.counts.writeBytes)})`);
console.log(`  step time: ${ms.toFixed(0)} ms (in memory)`);
