// Run as a child process (large-file-streaming.test.js), so that it starts from a clean heap:
//   node --expose-gc large-file-memory.mjs <local|s3> <megabytes> <storage folder>
// A site whose `files.limits.audio` is raised to the 200 MB ceiling (the 4a limit layers; no default changes)
// previews, then publishes the reviewed preview of, one page linking an MP3 of that size, on a local folder store
// (the Docker default) or on the SeaweedFS of docker-compose.yml. Memory is sampled every few milliseconds and at
// every piece of the file the store reads. Prints, as JSON: the outcomes, the file bytes each operation sent, and
// the peak growth of JavaScript heap plus buffers and of the resident set during each operation.
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';

import { resolveDataSettings } from '../../dist/sites/file-settings.js';
import { closeLocalStores, ensureBucket, openStore } from '../../dist/store/index.js';
import { createTestBucket, s3Environment } from '../store/helpers.js';
import { cleanupAll, live, open, setup } from './helpers.js';

const [mode, megabytes, folder] = process.argv.slice(2);
const MB = 1024 * 1024;
const SIZE = Number(megabytes) * MB;
const DATA = resolveDataSettings({ files: { limits: { audio: { maxBytes: 200 * MB } }, maxReleaseBytes: 200 * MB } });
const PAGE = '---\nid: walk\npath: /walk\ntitle: Walk\n---\n\n# Walk\n\n[Listen](./audio/walk.mp3)\n';

const memory = { heap: 0, rss: 0 };
const inUse = () => {
  const { heapUsed, arrayBuffers, external, rss } = process.memoryUsage();
  return { heap: heapUsed + Math.max(arrayBuffers, external), rss };
};
const sample = () => {
  const now = inUse();
  memory.heap = Math.max(memory.heap, now.heap);
  memory.rss = Math.max(memory.rss, now.rss);
};

/** Pieces of an MP3: an ID3 signature (all the audio check reads), then filler that differs per piece. */
async function* mp3Pieces() {
  for (let offset = 0; offset < SIZE; offset += MB) {
    const piece = Buffer.alloc(Math.min(MB, SIZE - offset), offset / MB);
    if (offset === 0) piece.write('ID3', 0, 'latin1');
    yield piece;
  }
}

async function writeMp3(file) {
  const hash = createHash('sha256');
  await pipeline(
    mp3Pieces(),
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

/** The store under test, wrapped so that every piece it reads of a streamed body samples memory and is counted. */
function watched(store) {
  const sent = { bytes: 0 };
  const putStream = store.putStreamCreateOnly.bind(store);
  const counting = () =>
    new TransformStream({
      transform(chunk, controller) {
        sent.bytes += chunk.byteLength;
        sample();
        controller.enqueue(chunk);
      },
    });
  const wrapper = Object.create(store);
  wrapper.putStreamCreateOnly = (key, body, options) => putStream(key, body.pipeThrough(counting()), options);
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

/** Runs one operation and returns its result with the peak growth of memory during it (MB). */
async function measured(run) {
  global.gc?.();
  const baseline = inUse();
  Object.assign(memory, baseline);
  const sampler = setInterval(sample, 5);
  try {
    const result = await run();
    sample();
    const grow = (value, from) => Math.round(((value - from) / MB) * 10) / 10;
    return {
      result,
      heapPeakMegabytes: grow(memory.heap, baseline.heap),
      rssPeakMegabytes: grow(memory.rss, baseline.rss),
    };
  } finally {
    clearInterval(sampler);
  }
}

const target = await storeOf();
const { store, sent } = watched(target.store);
try {
  const { ws, publisher } = await setup({ store, data: DATA });
  await mkdir(path.join(ws, 'content', 'audio'), { recursive: true });
  const sha256 = await writeMp3(path.join(ws, 'content', 'audio', 'walk.mp3'));
  await writeFile(path.join(ws, 'content', 'walk.md'), PAGE);
  const preview = await measured(() => publisher.preview({ pages: ['walk'], requestedBy: 'test' }));
  const previewSent = sent.bytes;
  const expect = { preview: preview.result.siteRelease };
  const publish = await measured(() => publisher.publish({ pages: ['walk'], requestedBy: 'test', expect }));
  const record = (await live(store)).cr.entries['/walk']?.metadata.files?.['audio/walk.mp3'] ?? null;
  const head = await store.head(`media/${sha256}.mp3`);
  publisher.close();
  console.log(
    JSON.stringify({
      mode,
      fileMegabytes: Number(megabytes),
      preview: { state: preview.result.state, code: preview.result.code ?? null, sent: previewSent },
      publish: { state: publish.result.state, code: publish.result.code ?? null, sent: sent.bytes - previewSent },
      record,
      stored: head,
      sha256,
      memory: {
        preview: { heap: preview.heapPeakMegabytes, rss: preview.rssPeakMegabytes },
        publish: { heap: publish.heapPeakMegabytes, rss: publish.rssPeakMegabytes },
      },
    }),
  );
} finally {
  await cleanupAll();
  await target.cleanup();
}
