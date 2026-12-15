// `up`: a new run. Writes the manifest and the plan, starts the bench project from the pinned image, signs
// the owner in, scaffolds the project folder, creates the site (release 1 from the project's commit) and takes
// checkpoint 0. `down`: removes the project's containers and volumes, only those carrying the run's label.
import { randomBytes } from 'node:crypto';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';

import { takeCheckpoint } from './checkpoint.mjs';
import { composeDown, composeUp, projectOf, serverLogs, writeProjectFiles } from './compose.mjs';
import { filesOf, openContext, runDirOf, runOf, SITE } from './context.mjs';
import { pushFilesOf } from './content.mjs';
import { docker, imageFacts } from './docker.mjs';
import { generatePlan } from './generate.mjs';
import { newManifest, updateManifest } from './manifest.mjs';
import { folderAfter } from './plan-model.mjs';
import { codeOf, scaffoldProject } from './project.mjs';
import { appendLine } from './series.mjs';
import { deviceToken, ownerSession } from './sign-in.mjs';
import { runStep } from './steps.mjs';

const MAX_PUSH_FILES = 2000;
const MAX_PUSH_BYTES = 500_000;
const SERVER_ENV = { FOLIWAKE_TRACE_ORIGIN_RATIO: '0', FOLIWAKE_TRACE_STORE_REQUESTS: '0' };

function portFree(port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', () => resolve(false));
    server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)));
  });
}

function newRunId(profile) {
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 12);
  return `${profile}-${stamp}-${randomBytes(2).toString('hex')}`;
}

/** Refuses a plan whose largest push is over what one `sources.push` takes. */
function checkPushSize(plan) {
  const folder = folderAfter(plan.pages, plan.ops);
  const files = pushFilesOf(plan.seed, folder);
  const bytes = files.reduce((total, file) => total + Math.ceil((file.data.length * 3) / 4), 0);
  if (files.length > MAX_PUSH_FILES || bytes > MAX_PUSH_BYTES) {
    throw new Error(`profile ${plan.profile}: a push of ${files.length} files, ${bytes} bytes is over the push limits`);
  }
  return { files: files.length, bytes };
}

async function signIn(run, files) {
  const target = { origin: run.origin, port: run.port };
  const session = await ownerSession(target, await serverLogs(run));
  const token = await deviceToken(target, session);
  await mkdir(path.dirname(files.token), { recursive: true, mode: 0o700 });
  await writeFile(files.token, token, { mode: 0o600 });
  await chmod(files.token, 0o600);
}

async function containerLimits(run) {
  const name = `${projectOf(run.id)}-foliwake-1`;
  const text = await docker(['container', 'inspect', name, '--format', '{{json .HostConfig}}']);
  const host = JSON.parse(text);
  return { nanoCpus: host.NanoCpus || null, memoryBytes: host.Memory || null };
}

/** Creates the site from the project's commit, as `foliwake create --create-site` does. */
async function createSite(ctx) {
  await scaffoldProject(ctx.project, SITE);
  const code = await codeOf(ctx.project);
  const input = { site: SITE, code, expect: { absent: true } };
  const step = await runStep(ctx.core, 'sites.create', () => ctx.core.call('sites.create', input));
  if (step.state !== 'succeeded') throw new Error(`sites.create ended ${step.state}`);
  const { result, ...record } = step;
  appendLine(ctx.files.series, { type: 'setup', at: new Date().toISOString(), steps: [record] });
}

/** `up`: a new run of `profileFile` from `image`. Returns its ID. */
export async function up({ profileFile, image, seed, port = 18610 }) {
  const profile = JSON.parse(await readFile(profileFile, 'utf8'));
  const id = newRunId(profile.name);
  const dir = runDirOf(id);
  for (const candidate of [port, port + 1]) {
    if (!(await portFree(candidate))) throw new Error(`port ${candidate} is in use; choose another with --port`);
  }
  await mkdir(dir, { recursive: true });
  const files = filesOf(dir);
  const plan = generatePlan(profile, seed ?? id);
  const push = checkPushSize(plan);
  await writeFile(files.plan, JSON.stringify(plan));
  const ports = { server: port, jaeger: port + 1 };
  const facts = await imageFacts(image);
  const settings = { id, profile, profileFile, seed: plan.seed, image: facts, ports, serverEnv: SERVER_ENV };
  const manifest = await newManifest({ ...settings, origin: `http://localhost:${port}`, jaegerMaxTraces: 20_000 });
  manifest.plan = { ops: plan.ops.length, depth: plan.depth, livePages: plan.livePages, largestPush: push };
  await writeFile(path.join(dir, 'run.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  await writeFile(path.join(dir, 'owner.json'), JSON.stringify({ run: id, project: projectOf(id) }, null, 2));
  const run = runOf(dir, manifest);
  await writeProjectFiles(run);
  await composeUp(run);
  const limits = await containerLimits(run);
  await updateManifest(dir, (m) => (m.container = { limits }));
  await signIn(run, files);
  const ctx = await openContext(id);
  await createSite(ctx);
  await takeCheckpoint(ctx, 0, { depth: 1, livePages: 0, preview: false }, { keep: true });
  await writeFile(files.state, JSON.stringify({ running: false, cleanStopAt: 0 }));
  return id;
}

/** `down`: the run's containers and volumes, removed only when every one carries its label. */
export async function down(id) {
  const ctx = await openContext(id);
  const removed = await composeDown(ctx.run);
  await updateManifest(ctx.run.dir, (m) => (m.downAt = new Date().toISOString()));
  return removed;
}
