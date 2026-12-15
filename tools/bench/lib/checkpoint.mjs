// Checkpoints of the build: fence writers, stop the service, snapshot everything together, verify the snapshot
// (checksums, both references readable, the chain's depth and head size as planned), then publish the
// checkpoint's manifest atomically (written beside, then renamed). Without a published manifest a checkpoint
// does not exist. Checkpoints at scenario depths are kept; the others rotate (the last `keep`).
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { lengthOf } from './series.mjs';
import { startService, stopService } from './service.mjs';
import { restoreSnapshot, takeSnapshot, verifyChecksums, walkStore } from './snapshot.mjs';

const UNFINISHED = new Set(['queued', 'running', 'accepted', 'pending', 'unknown']);

export const checkpointsDir = (run) => path.join(run.dir, 'checkpoints');
const nameOf = (index) => `cp-${String(index).padStart(6, '0')}`;

/** No operation queued, running or unknown, and no delivery work pending: refuses otherwise. */
async function fenceWriters(ctx) {
  const status = await ctx.core.call('sites.status', { site: ctx.site });
  const open = status.operations.filter((operation) => UNFINISHED.has(operation.state));
  if (open.length) throw new Error(`cannot checkpoint: ${open.length} operation(s) unfinished`);
  if (status.pendingInvalidations > 0) throw new Error('cannot checkpoint: delivery work pending');
  await ctx.traces?.drain();
}

function verifyWalk(walk, expected) {
  if (!walk.live) throw new Error('snapshot: the live reference is not readable');
  if (expected.preview && !walk.preview) throw new Error('snapshot: the preview reference is not readable');
  if (walk.live.depth !== expected.depth)
    throw new Error(`snapshot: depth ${walk.live.depth}, planned ${expected.depth}`);
  if (walk.live.ref.generation !== expected.depth) throw new Error('snapshot: live generation is not the depth');
  if (walk.live.head.pages !== expected.livePages) {
    throw new Error(`snapshot: ${walk.live.head.pages} pages in the head, planned ${expected.livePages}`);
  }
}

async function timed(times, name, work) {
  const started = performance.now();
  const result = await work();
  times[name] = Math.round(performance.now() - started);
  return result;
}

/**
 * Takes a checkpoint before plan operation `index` (all operations before it are done). `expected`:
 * { depth, livePages, preview }. Returns the published manifest.
 */
export async function takeCheckpoint(ctx, index, expected, { keep = false } = {}) {
  const run = ctx.run;
  const dir = path.join(checkpointsDir(run), nameOf(index));
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
  const times = {};
  await timed(times, 'fenceMs', () => fenceWriters(ctx));
  await timed(times, 'stopMs', () => stopService(run));
  try {
    const files = await timed(times, 'snapshotMs', () => takeSnapshot(run, dir));
    const walk = await timed(times, 'verifyMs', () => walkStore(run, ctx.site));
    verifyWalk(walk, expected);
    const offsets = { series: await lengthOf(ctx.files.series), phases: await lengthOf(ctx.files.phases) };
    const manifest = { index, keep, at: new Date().toISOString(), ...expected, files, walk, offsets, times };
    await writeFile(path.join(dir, 'manifest.json.tmp'), JSON.stringify(manifest, null, 2));
    await rename(path.join(dir, 'manifest.json.tmp'), path.join(dir, 'manifest.json'));
    return manifest;
  } finally {
    await timed(times, 'startMs', () => startService(run));
  }
}

/** Every published checkpoint manifest, oldest first. */
export async function checkpoints(run) {
  const names = (await readdir(checkpointsDir(run)).catch(() => [])).filter((name) => name.startsWith('cp-')).sort();
  const manifests = [];
  for (const name of names) {
    const file = path.join(checkpointsDir(run), name, 'manifest.json');
    const manifest = await readFile(file, 'utf8').then(JSON.parse, () => null);
    if (manifest) manifests.push(manifest);
  }
  return manifests;
}

/** Removes unpublished checkpoint folders and all but the newest `keep` of those not marked to be kept. */
export async function rotateCheckpoints(run, keep) {
  const published = await checkpoints(run);
  const names = new Set(published.map((manifest) => nameOf(manifest.index)));
  for (const name of await readdir(checkpointsDir(run))) {
    if (!names.has(name)) await rm(path.join(checkpointsDir(run), name), { recursive: true, force: true });
  }
  const rotating = published.filter((manifest) => !manifest.keep);
  for (const manifest of rotating.slice(0, Math.max(0, rotating.length - keep))) {
    await rm(path.join(checkpointsDir(run), nameOf(manifest.index)), { recursive: true, force: true });
  }
}

/** Restores the installation to a checkpoint (service stopped, volume replaced, service started). */
export async function restoreCheckpoint(run, manifest) {
  const dir = path.join(checkpointsDir(run), nameOf(manifest.index));
  const times = {};
  await timed(times, 'verifyMs', () => verifyChecksums(dir, manifest.files));
  await timed(times, 'stopMs', () => stopService(run));
  try {
    await timed(times, 'restoreMs', () => restoreSnapshot(run, dir));
  } finally {
    await timed(times, 'startMs', () => startService(run));
  }
  return times;
}
