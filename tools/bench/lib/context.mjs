// A run's working context, rebuilt from its folder: the run (ports, image), its plan, its token, a core
// client, the files of its series, and where its pages are delivered.
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { NEW_PAGES, generatePlan } from './generate.mjs';
import { readManifest } from './manifest.mjs';
import { assertEndpoint, guardOf } from './ownership.mjs';
import { rpcClient } from './rpc.mjs';

export const SITE = 'bench';
export const OUT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../out');
const LOOPBACK = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;

/** The run folder of `id`. */
export const runDirOf = (id) => path.join(OUT, id);

/** The run as the Compose and snapshot helpers need it, from its manifest. */
export function runOf(dir, manifest) {
  if (!LOOPBACK.test(manifest.origin)) throw new Error(`refusing a target that is not loopback: ${manifest.origin}`);
  return {
    id: manifest.id,
    dir,
    port: manifest.ports.server,
    jaegerPort: manifest.ports.jaeger,
    origin: manifest.origin,
    image: manifest.image,
    serverEnv: manifest.tracing.serverEnv,
    jaegerMaxTraces: manifest.tracing.jaegerMaxTraces,
    jaegerMemory: manifest.tracing.jaegerMemory ?? '1g',
  };
}

export function filesOf(dir) {
  return {
    plan: path.join(dir, 'plan.json'),
    series: path.join(dir, 'series.jsonl'),
    phases: path.join(dir, 'phases.jsonl'),
    progress: path.join(dir, 'progress.log'),
    state: path.join(dir, 'build-state.json'),
    token: path.join(dir, 'secrets', 'token'),
    traces: path.join(dir, 'traces'),
    diagnostics: path.join(dir, 'diagnostics.jsonl'),
    marker: path.join(dir, 'owner.json'),
    evidence: path.join(dir, 'evidence'),
    measure: path.join(dir, 'measure.json'),
    results: path.join(dir, 'results.json'),
    report: path.join(dir, 'report.md'),
  };
}

/** Pages that carry an image (the plan's pages and the pages it adds, which all have one). */
function imagePagesOf(plan) {
  return new Set([...plan.pages.filter((page) => page.image).map((page) => page.id), ...Object.values(NEW_PAGES)]);
}

function pathsOf(plan) {
  const paths = new Map(plan.pages.map((page) => [page.id, page.path]));
  for (const id of Object.values(NEW_PAGES)) paths.set(id, `/sx/${id}`);
  return paths;
}

/**
 * The plan's final live pages. Plans written before the plan recorded them get them from the generator
 * again (same profile, same seed), and only when it gives exactly the same operations.
 */
async function withFinalLive(plan) {
  if (plan.finalLive) return plan;
  const profileFile = path.resolve(OUT, '..', 'profiles', `${plan.profile}.json`);
  const again = generatePlan(JSON.parse(await readFile(profileFile, 'utf8')), plan.seed);
  if (JSON.stringify(again.ops) !== JSON.stringify(plan.ops)) throw new Error('the plan has no final live pages');
  return { ...plan, finalLive: again.finalLive };
}

/**
 * Everything a build or a scenario needs, for the run with ID `id`. `online` (the default): the run is not torn
 * down and its own running container serves the origin's port, verified before the token is read or sent.
 * Offline (report, export, teardown): no token, no requests.
 */
export async function openContext(id, { online = true } = {}) {
  const dir = runDirOf(id);
  const manifest = await readManifest(dir);
  const run = runOf(dir, manifest);
  const files = filesOf(dir);
  const ctx = { run, manifest, files, site: SITE, seed: manifest.seed, port: run.port };
  if (!online) return ctx;
  if (manifest.downAt) throw new Error(`run ${id} was torn down at ${manifest.downAt}`);
  await assertEndpoint(run);
  const plan = await withFinalLive(JSON.parse(await readFile(files.plan, 'utf8')));
  const token = (await readFile(files.token, 'utf8')).trim();
  return {
    ...ctx,
    plan,
    core: rpcClient({ origin: run.origin, port: run.port, token, guard: guardOf(run) }),
    guard: guardOf(run),
    liveBase: `http://${SITE}.live.localhost:${run.port}`,
    previewBase: `http://${SITE}.preview.localhost:${run.port}`,
    pathOf: pathsOf(plan),
    imagePages: imagePagesOf(plan),
    project: path.join(dir, 'project'),
  };
}

/** The plan of a run, without the server (report). */
export async function readPlan(ctx) {
  return withFinalLive(JSON.parse(await readFile(ctx.files.plan, 'utf8')));
}
