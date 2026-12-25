// A cold read in a process of its own, for journal-measure.test.js: the parent writes the journal into a folder store
// and closes it; this process loads the engine, notes its high-water mark of resident memory, reads the journal cold,
// and prints one JSON line with the time, the gets and the high-water mark before and after the read (the kernel's
// maximum resident set: no sampling can miss synchronous work).
// argv: <root> <scope JSON> <batch or -> <in flight or ->.
import { writeSync } from 'node:fs';

import { createFilesystemStore } from '@foliwake/versioned-repository/store/filesystem';

import { newCatalogProcess, openCatalog } from '../../dist/catalog/journal/catalog.js';

const [root, scopeJson, batch, inFlight] = process.argv.slice(2);
const number = (value) => (value === '-' ? undefined : Number(value));
const highWaterMiB = () => process.resourceUsage().maxRSS / 1024;

const store = createFilesystemStore({ root });
let gets = 0;
const counted = { ...store, get: (key, options) => (gets++, store.get(key, options)) };
const scope = JSON.parse(scopeJson);
const catalog = openCatalog(
  { store: counted, scope, budgets: { readinessMs: 600_000 } },
  { process: newCatalogProcess(number(inFlight)), olderBatch: number(batch) },
);
const baselineMiB = highWaterMiB();
const started = performance.now();
const read = await catalog.read();
const ms = performance.now() - started;
const line = { seq: read.state.seq, ms, gets, baselineMiB, peakMiB: highWaterMiB() };
writeSync(1, `${JSON.stringify(line)}\n`);
store.close();
