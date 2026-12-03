// Run as a child process, one per measurement, so that each starts from a clean heap.
//   node memory-probe.mjs <buffered|streamed> <megabytes>
// Serves one generated file through the origin and the S3 store, reads it all over HTTP and discards it.
// Prints the peak growth of JavaScript heap plus buffers during the transfer, as JSON.
import http from 'node:http';

import { startOrigin } from '@foliwake/origin/server';
import { createS3Store } from '@foliwake/versioned-repository/store/s3';
import { fakeS3, generatedHash, releaseObjects } from './fake-s3.mjs';

const [mode, megabytes] = process.argv.slice(2);
const SAMPLE_EVERY_MS = 2;
const size = Number(megabytes) * 1024 * 1024;
const MEDIA_KEY = `media/${generatedHash(size)}.bin`;

function createStore() {
  const { objects } = releaseObjects({ mediaKeys: [MEDIA_KEY] });
  objects[MEDIA_KEY] = { size };
  const { fetchImpl } = fakeS3({ objects });
  return createS3Store({ endpoint: 'http://s3.test', bucket: 'test', region: 'auto', accessKeyId: 'k', secretAccessKey: 's', fetch: fetchImpl });
}

function memoryInUse() {
  const { heapUsed, arrayBuffers, external } = process.memoryUsage();
  // arrayBuffers is part of external, and node:http's buffers are in both.
  return heapUsed + Math.max(arrayBuffers, external);
}

function readAll(port, path) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path }, (res) => {
      let received = 0;
      res.on('data', (chunk) => {
        received += chunk.length;
      });
      res.on('end', () => resolve({ status: res.statusCode, received }));
    }).on('error', reject);
  });
}

const store = createStore();
const assetStreams = {
  head: (key) => store.head(key),
  open: (key, range) => store.getStream(key, { range }),
};
const options = mode === 'streamed' ? { assetStreams } : {};
const server = await startOrigin({ port: 0, log() {}, store, channel: 'live', ...options });

global.gc?.();
const baseline = memoryInUse();
let peak = baseline;
const sampler = setInterval(() => {
  peak = Math.max(peak, memoryInUse());
}, SAMPLE_EVERY_MS);

const result = await readAll(server.address().port, `/${MEDIA_KEY}`);
peak = Math.max(peak, memoryInUse());
clearInterval(sampler);
server.close();

const toMegabytes = (bytes) => Math.round((bytes / 1024 / 1024) * 10) / 10;
console.log(JSON.stringify({ mode, fileMegabytes: Number(megabytes), ...result, peakGrowthMegabytes: toMegabytes(peak - baseline) }));
process.exit(0);
