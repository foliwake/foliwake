// The run manifest (run.json): the reproduction contract of the run. `up` writes it; the build adds the
// achieved workload and the final snapshot's checksum; the scenarios add the cache state each started from.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, readdir, rename, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { docker, dockerVersions } from './docker.mjs';

const BENCH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** What B1 cannot measure yet, stated in every manifest and report. */
export const LIMITS = [
  'SQLite store only; it has no physical-request counters: times, phases and logical counters (zero on SQLite).',
  'Phases come from exported traces (Jaeger), not from a per-operation timing report in the engine.',
  "No claim time: 'accept to trace start' is measured, which precedes the executor's claim.",
  'No commit acknowledgement time: live committed_at is fixed before the CAS and is recorded only as such.',
  'Delivery has no spans inside a request.',
  'The Docker package has no Varnish: every delivery number is the Varnish-bypass case.',
  'Pages go through the cli-push source: at most 2,000 files and about 500 KB a push, which caps the head size.',
  'A cold start restarts the process; the operating system page cache is not dropped.',
  "Memory is the container's (docker stats), not the process's resident size.",
  'No tracing-off control run for the observer effect.',
];

const run = (command, args, cwd) =>
  new Promise((resolve) => {
    execFile(command, args, { cwd, timeout: 30_000 }, (error, stdout) => resolve(error ? null : stdout.trim()));
  });

/** SHA-256 of every file of the bench (code and profiles): the generator's revision. */
async function benchDigest() {
  const hash = createHash('sha256');
  const files = (await readdir(BENCH, { recursive: true }))
    .filter((name) => /\.(mjs|json)$/.test(name) && !name.startsWith('out'))
    .sort();
  for (const name of files)
    hash
      .update(`${name}\0`)
      .update(await readFile(path.join(BENCH, name)))
      .update('\0');
  return hash.digest('hex');
}

async function benchRevision() {
  const commit = await run('git', ['rev-parse', 'HEAD'], BENCH);
  const dirty = (await run('git', ['status', '--porcelain', '--', '.'], BENCH)) !== '';
  return { commit, dirty, filesSha256: await benchDigest() };
}

async function dockerHost() {
  const info = JSON.parse(await docker(['info', '--format', '{{json .}}']));
  return { versions: await dockerVersions(), cpus: info.NCPU ?? null, memoryBytes: info.MemTotal ?? null };
}

function hostFacts() {
  const cpus = os.cpus();
  return {
    node: process.version,
    os: { platform: os.platform(), release: os.release(), arch: os.arch() },
    cpu: { model: cpus[0]?.model ?? null, count: cpus.length },
    memoryBytes: os.totalmem(),
  };
}

/** The manifest `up` writes. */
export async function newManifest({
  id,
  profile,
  profileFile,
  seed,
  image,
  ports,
  origin,
  serverEnv,
  jaegerMaxTraces,
}) {
  return {
    schema: 'foliwake-bench-run/1',
    id,
    createdAt: new Date().toISOString(),
    profile: { name: profile.name, file: path.basename(profileFile), sha256: await sha256File(profileFile) },
    seed,
    image,
    engineCommit: image.revision,
    generator: await benchRevision(),
    host: hostFacts(),
    docker: await dockerHost(),
    store: { variant: 'sqlite', proxy: null },
    tracing: { serverEnv, jaegerMaxTraces, jaegerMemory: '1g', storeSpans: false },
    ports,
    origin,
    achieved: null,
    snapshot: null,
    scenarios: {},
    limits: LIMITS,
  };
}

export async function sha256File(file) {
  return createHash('sha256')
    .update(await readFile(file))
    .digest('hex');
}

export const manifestFile = (dir) => path.join(dir, 'run.json');

export async function readManifest(dir) {
  return JSON.parse(await readFile(manifestFile(dir), 'utf8'));
}

/** Changes the manifest with `change(manifest)` and writes it atomically. */
export async function updateManifest(dir, change) {
  const manifest = await readManifest(dir);
  change(manifest);
  await writeFile(`${manifestFile(dir)}.tmp`, `${JSON.stringify(manifest, null, 2)}\n`);
  await rename(`${manifestFile(dir)}.tmp`, manifestFile(dir));
  return manifest;
}
