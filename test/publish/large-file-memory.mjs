// Run as a child process (large-file-streaming.test.js), so that it starts from a clean heap:
//   node --expose-gc large-file-memory.mjs <local|s3> <megabytes> <storage folder>
// A site whose `files.limits.audio` is raised to the 200 MB ceiling and `maxReleaseBytes` to 400 MB (the 4a limit
// layers; no default changes)
// previews, then publishes the reviewed preview of, one page linking an MP3 of that size, on a local folder store
// (the Docker default) or on the SeaweedFS of docker-compose.yml. Then a publisher that reads stored files back
// (FOLIWAKE_VERIFY_EXISTING=1) previews that page again, and publishes directly (no preview) a second page linking
// another MP3 of that size. Memory is sampled every few milliseconds, at every piece of a file the store is given, and
// at every piece read back from it: a local store's pieces arrive without a pause in which a timer could run.
// Prints, as JSON: the outcomes, the media bytes each operation sent (streamed or not), and the peak growth during each
// operation of what is held (heap and buffers after a collection), of heap and buffers with their garbage, and of the
// resident set.
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

import { resolveDataSettings } from '../../dist/sites/file-settings.js';
import { closeLocalStores, ensureBucket, openStore } from '../../dist/store/index.js';
import { createTestBucket, s3Environment } from '../store/helpers.js';
import { cleanupAll, live, open, setup } from './helpers.js';

const [mode, megabytes, folder] = process.argv.slice(2);
const MB = 1024 * 1024;
const SIZE = Number(megabytes) * MB;
const DATA = resolveDataSettings({ files: { limits: { audio: { maxBytes: 200 * MB } }, maxReleaseBytes: 400 * MB } });
const pageOf = (id, file) =>
  `---\nid: ${id}\npath: /${id}\ntitle: ${id}\n---\n\n# ${id}\n\n[Listen](./audio/${file})\n`;

const PAUSE_MS = 10;

const inUse = () => {
  const { heapUsed, arrayBuffers, external, rss } = process.memoryUsage();
  return { heap: heapUsed + Math.max(arrayBuffers, external), rss };
};

// Two collections: after one, buffers that nothing holds can still be counted, up to tens of megabytes of them.
function collect() {
  global.gc();
  global.gc();
}

const peak = { held: 0, heap: 0, rss: 0 };
let isMeasuring = false;

/**
 * One look at memory. `heap` and `rss` are read as they are, garbage included: they show a large piece that was
 * already dropped. `held` is read after a forced collection: what the code still refers to at this moment, which
 * does not depend on when V8 collects. The forced collections also keep the garbage in `heap` small.
 */
function sample() {
  if (!isMeasuring) return;
  const now = inUse();
  peak.heap = Math.max(peak.heap, now.heap);
  peak.rss = Math.max(peak.rss, now.rss);
  collect();
  peak.held = Math.max(peak.held, inUse().heap);
}

/** Pieces of an MP3: an ID3 signature (all the audio check reads), then filler that differs per piece. */
async function* mp3Pieces(salt) {
  for (let offset = 0; offset < SIZE; offset += MB) {
    const piece = Buffer.alloc(Math.min(MB, SIZE - offset), (offset / MB + salt) % 256);
    if (offset === 0) piece.write('ID3', 0, 'latin1');
    yield piece;
  }
}

async function writeMp3(file, salt) {
  const hash = createHash('sha256');
  await pipeline(
    mp3Pieces(salt),
    async function* (source) {
      for await (const piece of source) {
        hash.update(piece);
        yield piece;
      }
    },
    createWriteStream(file),
  );
  return hash.digest('hex');
}

/** `body`, with memory sampled at every piece; `onPiece` gets its length. */
function sampledBody(body, onPiece = () => {}) {
  const sampling = new TransformStream({
    transform(chunk, controller) {
      onPiece(chunk.byteLength);
      sample();
      controller.enqueue(chunk);
    },
  });
  return body.pipeThrough(sampling);
}

/**
 * The store under test, wrapped so that memory is sampled at every piece it reads or sends of a streamed body. The
 * media bytes it is given are counted, streamed or whole.
 */
function watched(store) {
  const sent = { bytes: 0 };
  const putStream = store.putStreamCreateOnly.bind(store);
  const putWhole = store.putCreateOnly.bind(store);
  const getStream = store.getStream.bind(store);
  const count = (bytes) => {
    sent.bytes += bytes;
  };
  const wrapper = Object.create(store);
  wrapper.putStreamCreateOnly = (key, body, options) => putStream(key, sampledBody(body, count), options);
  wrapper.getStream = async (key, options) => {
    const opened = await getStream(key, options);
    return opened.status === 'ok' ? { ...opened, stream: sampledBody(opened.stream) } : opened;
  };
  wrapper.putCreateOnly = (key, bytes, contentType) => {
    if (key.startsWith('media/')) count(bytes.byteLength);
    return putWhole(key, bytes, contentType);
  };
  return { store: wrapper, sent };
}

async function storeOf() {
  if (mode === 'local') {
    const endpoint = pathToFileURL(path.join(folder, 'storage')).href;
    const store = openStore({
      endpoint,
      bucket: 'site',
      region: 'us-east-1',
      accessKeyId: 'unused',
      secretAccessKey: 'unused',
    });
    await ensureBucket(store);
    return { store, cleanup: async () => closeLocalStores() };
  }
  const bucket = await createTestBucket(await s3Environment());
  return { store: bucket.makeStore({ timeoutMs: 60_000 }), cleanup: () => bucket.cleanup() };
}

/** Samples until `isMeasuring` ends, with a pause after each sample, however long it took. */
async function sampleAlongside() {
  while (isMeasuring) {
    sample();
    await sleep(PAUSE_MS);
  }
}

/** Runs one operation and returns its result with the peak growth of memory during it (MB). */
async function measured(run) {
  collect();
  const baseline = inUse();
  Object.assign(peak, baseline, { held: baseline.heap });
  isMeasuring = true;
  const sampling = sampleAlongside();
  try {
    const result = await run();
    sample();
    const grown = (value, from) => Math.round(((value - from) / MB) * 10) / 10;
    const memory = {
      held: grown(peak.held, baseline.heap),
      heap: grown(peak.heap, baseline.heap),
      rss: grown(peak.rss, baseline.rss),
    };
    return { result, memory };
  } finally {
    isMeasuring = false;
    await sampling;
  }
}

/** One measured operation and the media bytes it sent. */
async function step(sent, run) {
  const before = sent.bytes;
  const { result, memory } = await measured(run);
  const outcome = { state: result.state, code: result.code ?? null, sent: sent.bytes - before };
  return { result, outcome, memory };
}

async function addPage(ws, id, salt) {
  const sha256 = await writeMp3(path.join(ws, 'content', 'audio', `${id}.mp3`), salt);
  await writeFile(path.join(ws, 'content', `${id}.md`), pageOf(id, `${id}.mp3`));
  return sha256;
}

const target = await storeOf();
const { store, sent } = watched(target.store);
try {
  const { ws, publisher } = await setup({ store, data: DATA });
  await mkdir(path.join(ws, 'content', 'audio'), { recursive: true });
  const sha256 = await addPage(ws, 'walk', 0);
  const preview = await step(sent, () => publisher.preview({ pages: ['walk'], requestedBy: 'test' }));
  const expect = { preview: preview.result.siteRelease };
  const publish = await step(sent, () => publisher.publish({ pages: ['walk'], requestedBy: 'test', expect }));
  const record = (await live(store)).cr.entries['/walk']?.metadata.files?.['audio/walk.mp3'] ?? null;
  const head = await store.head(`media/${sha256}.mp3`);
  publisher.close();
  const verifying = await open(ws, store, { data: DATA, verifyExisting: true });
  await writeFile(path.join(ws, 'content', 'walk.md'), `${pageOf('walk', 'walk.mp3')}\nAgain.\n`);
  const verified = await step(sent, () => verifying.preview({ pages: ['walk'], requestedBy: 'test' }));
  await addPage(ws, 'river', 7);
  const direct = await step(sent, () => verifying.publish({ pages: ['river'], requestedBy: 'test' }));
  verifying.close();
  const steps = { preview, publish, verified, direct };
  const outcomes = Object.fromEntries(Object.entries(steps).map(([name, done]) => [name, done.outcome]));
  const memoryOf = Object.fromEntries(Object.entries(steps).map(([name, done]) => [name, done.memory]));
  const fileMegabytes = Number(megabytes);
  console.log(JSON.stringify({ mode, fileMegabytes, ...outcomes, record, stored: head, sha256, memory: memoryOf }));
} finally {
  await cleanupAll();
  await target.cleanup();
}
