// Run as a child process.  node --expose-gc oversized-probe.mjs <unlimited|limited> <entries>
// Asks the origin for a page that does not exist, from a site whose content release has that many entries,
// which has to read the record to answer 404. Prints the status and the peak growth of heap plus buffers.
import http from 'node:http';

import { WORKER_READ_LIMITS, createBoundedStore, startOrigin } from '@foliwake/origin/server';
import { createS3Store } from '@foliwake/versioned-repository/store/s3';
import { contentReleaseBytes } from './content-record.mjs';
import { fakeS3, releaseObjects } from '../origin-streaming/fake-s3.mjs';

const [mode, entries] = process.argv.slice(2);
const SAMPLE_EVERY_MS = 2;

function memoryInUse() {
  const { heapUsed, arrayBuffers, external } = process.memoryUsage();
  return heapUsed + Math.max(arrayBuffers, external);
}

function statusOf(port, path) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    }).on('error', reject);
  });
}

const { objects } = releaseObjects({});
const contentKey = Object.keys(objects).find((key) => key.startsWith('content-releases/'));
objects[contentKey] = { bytes: contentReleaseBytes(Number(entries)) };
const fake = fakeS3({ objects });
const s3 = createS3Store({ endpoint: 'http://s3.test', bucket: 'test', region: 'auto', accessKeyId: 'k', secretAccessKey: 's', fetch: fake.fetchImpl });

const logged = [];
const log = (text) => logged.push(text);
const isLimited = mode === 'limited';
const store = isLimited ? createBoundedStore(s3, WORKER_READ_LIMITS.maxObjectBytes) : s3;
const server = await startOrigin({ port: 0, log, store, channel: 'live', readLimits: isLimited ? WORKER_READ_LIMITS : null });

global.gc();
const baseline = memoryInUse();
let peak = baseline;
const sampler = setInterval(() => {
  peak = Math.max(peak, memoryInUse());
}, SAMPLE_EVERY_MS);
const status = await statusOf(server.address().port, '/absent');
peak = Math.max(peak, memoryInUse());
clearInterval(sampler);
server.close();

console.log(JSON.stringify({
  mode,
  entries: Number(entries),
  recordMegabytes: Math.round((objects[contentKey].bytes.length / 1024 / 1024) * 10) / 10,
  status,
  peakGrowthMegabytes: Math.round(((peak - baseline) / 1024 / 1024) * 10) / 10,
  logged,
}));
process.exit(0);
