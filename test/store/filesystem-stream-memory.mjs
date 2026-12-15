// Run as a child process (filesystem-stream.test.js), so that it starts from a clean heap:
//   node --expose-gc filesystem-stream-memory.mjs <root> <megabytes>
// Streams a generated body of that size into a filesystem store, then reads it back with getStream and discards it.
// Prints the peak growth of JavaScript heap plus buffers during each, as JSON.
import { createHash, randomBytes } from 'node:crypto';

import { createFilesystemStore } from '@foliwake/versioned-repository/store/filesystem';

const [root, megabytes] = process.argv.slice(2);
const MiB = 1024 * 1024;
const size = Number(megabytes) * MiB;
const block = randomBytes(MiB);

/** Piece `i` of the body: the random block, its first bytes made unique to the piece. */
function piece(i) {
  const bytes = Buffer.from(block);
  bytes.writeUInt32BE(i, 0);
  return bytes;
}

// The work runs in microtasks (a generated body, synchronous SQLite): a timer would never fire during it, so memory
// is sampled by the work itself, at every piece written or read.
let peak = 0;
const sample = () => {
  peak = Math.max(peak, memoryInUse());
};

function generated() {
  let i = 0;
  return new ReadableStream({
    pull(controller) {
      sample();
      if (i * MiB >= size) return controller.close();
      controller.enqueue(piece(i));
      i += 1;
    },
  });
}

function sha256OfGenerated() {
  const hash = createHash('sha256');
  for (let i = 0; i * MiB < size; i++) hash.update(piece(i));
  return hash.digest('hex');
}

function memoryInUse() {
  const { heapUsed, arrayBuffers, external } = process.memoryUsage();
  return heapUsed + Math.max(arrayBuffers, external);
}

/** Runs `work` and returns the peak growth of memory in use during it, in MB. */
async function peakDuring(work) {
  global.gc?.();
  const baseline = memoryInUse();
  peak = baseline;
  const result = await work();
  sample();
  return { result, megabytes: Math.round(((peak - baseline) / MiB) * 10) / 10 };
}

const sha256 = sha256OfGenerated();
const store = createFilesystemStore({ root });
const write = await peakDuring(() => store.putStreamCreateOnly('media/big.mp3', generated(), { bytes: size, sha256 }));
if (write.result.status !== 'created') throw new Error(`write answered ${JSON.stringify(write.result)}`);
const read = await peakDuring(async () => {
  const opened = await store.getStream('media/big.mp3');
  let received = 0;
  for await (const chunk of opened.stream) {
    received += chunk.byteLength;
    sample();
  }
  return received;
});
store.close();
console.log(
  JSON.stringify({ read: read.result, writePeakMegabytes: write.megabytes, readPeakMegabytes: read.megabytes }),
);
