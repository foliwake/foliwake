// A run's working context, rebuilt from its folder: the run (ports, image), its plan, its token, a core
// client, the files of its series, and where its pages are delivered.
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { NEW_PAGES, generatePlan } from './generate.mjs';
import { readManifest } from './manifest.mjs';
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
    evidence: path.join(dir, 'evidence'),
    results: path.join(dir, 'results.json'),
    report: path.join(dir, 'report.md'),
  };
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

/** Everything a build or a scenario needs, for the run with ID `id`. */
export async function openContext(id) {
  const dir = runDirOf(id);
  const manifest = await readManifest(dir);
  const run = runOf(dir, manifest);
  const files = filesOf(dir);
  const plan = await withFinalLive(JSON.parse(await readFile(files.plan, 'utf8')));
  const token = (await readFile(files.token, 'utf8')).trim();
  return {
    run,
    manifest,
    files,
    plan,
    site: SITE,
    seed: manifest.seed,
    port: run.port,
    core: rpcClient({ origin: run.origin, port: run.port, token }),
    liveBase: `http://${SITE}.live.localhost:${run.port}`,
    pathOf: pathsOf(plan),
    project: path.join(dir, 'project'),
  };
}
