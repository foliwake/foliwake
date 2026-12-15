// Checkpoints of the build: fence writers on both operation layers, stop the service, snapshot everything
// together, verify the ARCHIVE (checksums; unpacked and walked: both references readable, the chain's depth and
// head size as planned), then publish the checkpoint's manifest atomically. Without a published manifest a
// checkpoint does not exist. Checkpoints at scenario depths are kept; the others rotate (the last `keep`).
// A restore verifies checksums, unpacks, walks the restored volume against the manifest, and only then starts
// the service; a failed restore leaves it stopped.
import { chmod, mkdir, readdir, rm } from 'node:fs/promises';
import path from 'node:path';

import { readJsonOr, writeJsonAtomic } from './atomic.mjs';
import { fenceProblems } from './fence.mjs';
import { lengthOf } from './series.mjs';
import { startService, stopService } from './service.mjs';
import { restoreSnapshot, takeSnapshot, verifyChecksums, walkArchive, walkStore } from './snapshot.mjs';

export const checkpointsDir = (run) => path.join(run.dir, 'checkpoints');
const nameOf = (index) => `cp-${String(index).padStart(6, '0')}`;

/** Refuses a checkpoint while any writer is unfinished on either layer, or delivery work is pending. */
async function fenceWriters(ctx) {
  const status = await ctx.core.call('sites.status', { site: ctx.site });
  const { operations } = await ctx.core.call('operations.list', { site: ctx.site, limit: 100 });
  const problems = fenceProblems(status, operations);
  if (problems.length) throw new Error(`cannot checkpoint: ${problems.join('; ')}`);
  await ctx.traces?.drain();
}

/** Problems of a walk against what the plan (or a manifest) expects. */
export function walkProblems(walk, expected) {
  const problems = [];
  if (!walk.live) return ['the live reference is not readable'];
  if (expected.preview && !walk.preview) problems.push('the preview reference is not readable');
  if (walk.live.depth !== expected.depth) problems.push(`depth ${walk.live.depth}, expected ${expected.depth}`);
  if (walk.live.ref.generation !== expected.depth) problems.push('the live generation is not the depth');
  if (walk.live.head.pages !== expected.livePages) {
    problems.push(`${walk.live.head.pages} pages in the head, expected ${expected.livePages}`);
  }
  if (!walk.writers) problems.push('the walk did not check stored writers');
  for (const [name, count] of Object.entries(walk.writers ?? {})) {
    if (count > 0) problems.push(`${count} stored writer(s): ${name}`);
  }
  if (expected.liveRelease && walk.live.ref.site_release !== expected.liveRelease) problems.push('live differs');
  if (expected.previewRelease && walk.preview?.site_release !== expected.previewRelease) {
    problems.push('preview differs');
  }
  return problems;
}

function refuseWalk(what, walk, expected) {
  const problems = walkProblems(walk, expected);
  if (problems.length) throw new Error(`${what}: ${problems.join('; ')}`);
}

async function timed(times, name, work) {
  const started = performance.now();
  const result = await work();
  times[name] = Math.round(performance.now() - started);
  return result;
}

/** Archives the stopped installation and verifies the archive; returns the manifest, unpublished. */
async function snapshotVerified(ctx, dir, index, expected, keep, times) {
  const files = await timed(times, 'snapshotMs', () => takeSnapshot(ctx.run, dir));
  const walk = await timed(times, 'verifyMs', () => walkArchive(ctx.run, dir, ctx.site));
  refuseWalk('snapshot', walk, expected);
  const offsets = { series: await lengthOf(ctx.files.series), phases: await lengthOf(ctx.files.phases) };
  const references = { liveRelease: walk.live.ref.site_release, previewRelease: walk.preview?.site_release ?? null };
  return { index, keep, at: new Date().toISOString(), ...expected, ...references, files, walk, offsets, times };
}

/**
 * Takes a checkpoint before plan operation `index` (all operations before it are done). `expected`:
 * { depth, livePages, preview }. Returns the published manifest; its times (start included) also go to
 * the diagnostics file.
 */
export async function takeCheckpoint(ctx, index, expected, { keep = false } = {}) {
  const dir = path.join(checkpointsDir(ctx.run), nameOf(index));
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(checkpointsDir(ctx.run), 0o700);
  const times = {};
  await timed(times, 'fenceMs', () => fenceWriters(ctx));
  await timed(times, 'stopMs', () => stopService(ctx.run));
  let manifest;
  try {
    manifest = await snapshotVerified(ctx, dir, index, expected, keep, times);
    await writeJsonAtomic(path.join(dir, 'manifest.json'), manifest);
  } finally {
    await timed(times, 'startMs', () => startService(ctx.run));
  }
  return manifest;
}

/** Every published checkpoint manifest, oldest first. */
export async function checkpoints(run) {
  const names = (await readdir(checkpointsDir(run)).catch(() => [])).filter((name) => name.startsWith('cp-')).sort();
  const manifests = [];
  for (const name of names) {
    const manifest = await readJsonOr(path.join(checkpointsDir(run), name, 'manifest.json'), null);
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

/** Restores the installation to a checkpoint; the service starts only after the restored volume verified. */
export async function restoreCheckpoint(run, manifest, site = 'bench') {
  const dir = path.join(checkpointsDir(run), nameOf(manifest.index));
  const times = {};
  await timed(times, 'verifyMs', () => verifyChecksums(dir, manifest.files));
  await timed(times, 'stopMs', () => stopService(run));
  await timed(times, 'restoreMs', () => restoreSnapshot(run, dir));
  const walk = await timed(times, 'walkMs', () => walkStore(run, site));
  refuseWalk('restore', walk, manifest);
  await timed(times, 'startMs', () => startService(run));
  return times;
}
