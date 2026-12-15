// The bench installation: the standard Docker package (deploy/docker/compose.yaml with its observability
// overlay), unchanged, under a Compose project of its own (`foliwake-bench-<run id>`), with its own volumes,
// loopback ports and environment file. The bench's override only adds labels, environment variables the package
// leaves unset, `restart: "no"` and a memory limit for Jaeger. Compose sees no inherited variable (docker.mjs);
// the resolved configuration is checked before anything starts; teardown removes only what carries this run's label.
import { chmod, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { docker } from './docker.mjs';
import { RUN_LABEL, assertNothingExists, assertOwned, projectOf } from './ownership.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const PACKAGE_FILES = ['deploy/docker/compose.yaml', 'deploy/docker/compose.observability.yaml'];
const UP_TIMEOUT_MS = 300_000;

export { dataVolumeOf, projectOf, RUN_LABEL } from './ownership.mjs';

/** The bench's override: labels on every service and volume, its own environment, no restart policy. */
function overrideYaml(run) {
  const label = `{ ${RUN_LABEL}: '${run.id}' }`;
  const environment = Object.entries(run.serverEnv)
    .map(([name, value]) => `      ${name}: '${value}'`)
    .join('\n');
  return [
    'services:',
    '  foliwake:',
    `    labels: ${label}`,
    "    restart: 'no'",
    '    environment:',
    environment,
    '  jaeger:',
    `    labels: ${label}`,
    `    mem_limit: '${run.jaegerMemory}'`,
    "    restart: 'no'",
    'volumes:',
    `  data: { labels: ${label} }`,
    `  jaeger-data: { labels: ${label} }`,
    '',
  ].join('\n');
}

/** The package's variables for this project: the pinned image, loopback ports, the owner address. */
function envValues(run) {
  return {
    COMPOSE_PROJECT_NAME: projectOf(run.id),
    FOLIWAKE_IMAGE: run.image.id,
    FOLIWAKE_BIND: '127.0.0.1',
    FOLIWAKE_HOST_PORT: String(run.port),
    FOLIWAKE_PUBLIC_ORIGIN: run.origin,
    FOLIWAKE_OWNER_EMAIL: 'bench-owner@example.com',
    JAEGER_UI_PORT: String(run.jaegerPort),
    JAEGER_MAX_TRACES: String(run.jaegerMaxTraces),
  };
}

/** Writes the override and the environment file into the run folder. */
export async function writeProjectFiles(run) {
  await writeFile(path.join(run.dir, 'compose.override.yaml'), overrideYaml(run), { mode: 0o600 });
  const env = path.join(run.dir, 'compose.env');
  const text = Object.entries(envValues(run)).map(([name, value]) => `${name}=${value}\n`);
  await writeFile(env, text.join(''), { mode: 0o600 });
  await chmod(env, 0o600);
}

/** `docker compose` arguments for this run's project, before the subcommand. */
function composeArgs(run) {
  const files = PACKAGE_FILES.flatMap((file) => ['-f', path.join(REPO, file)]);
  const override = ['-f', path.join(run.dir, 'compose.override.yaml')];
  const env = ['--env-file', path.join(run.dir, 'compose.env')];
  return ['compose', '-p', projectOf(run.id), ...env, ...files, ...override, '--profile', 'observability'];
}

/** Runs one `docker compose` subcommand of this project. */
export const compose = (run, args, options = {}) => docker([...composeArgs(run), ...args], options);

const loopback = (ports, published) =>
  (ports ?? []).length > 0 && ports.every((p) => p.host_ip === '127.0.0.1' && String(p.published) === published);

/** Problems of the resolved Compose configuration against the run: image, ports, origin, labels. */
export function configProblems(run, config) {
  const problems = [];
  const service = config.services?.foliwake;
  const jaeger = config.services?.jaeger;
  if (config.name !== projectOf(run.id)) problems.push(`project ${config.name}`);
  if (service?.image !== run.image.id) problems.push(`image ${service?.image}`);
  if (!loopback(service?.ports, String(run.port))) problems.push('the server is not published on its loopback port');
  if (!loopback(jaeger?.ports, String(run.jaegerPort))) problems.push('Jaeger is not published on its loopback port');
  if (service?.environment?.FOLIWAKE_PUBLIC_ORIGIN !== run.origin) problems.push('the public origin differs');
  for (const name of ['foliwake', 'jaeger']) {
    if (config.services?.[name]?.labels?.[RUN_LABEL] !== run.id) problems.push(`${name} is not labelled`);
  }
  return problems;
}

/** Refuses to start when the resolved configuration is not the run's. */
async function verifyConfig(run) {
  const config = JSON.parse(await compose(run, ['config', '--format', 'json']));
  const problems = configProblems(run, config);
  if (problems.length) throw new Error(`refusing to start: the resolved configuration differs: ${problems.join('; ')}`);
}

/**
 * Starts the project from the pinned image and waits until it is healthy. It never builds; it pulls only a
 * pinned image that is missing (Jaeger's, by digest). Refuses when anything of the project exists already.
 */
export async function composeUp(run) {
  await verifyConfig(run);
  await assertNothingExists(run);
  const args = ['up', '-d', '--wait', '--wait-timeout', '240', '--pull', 'missing', '--no-build'];
  await compose(run, args, { timeoutMs: UP_TIMEOUT_MS });
  await assertOwned(run, 'to use the started project');
}

/** The server's log since it was created. */
export const serverLogs = (run) => compose(run, ['logs', '--no-color', '--no-log-prefix', 'foliwake']);

/** Removes the project's containers and volumes, only when every one of them is this run's. */
export async function composeDown(run) {
  const owned = await assertOwned(run, 'teardown', { complete: false });
  await compose(run, ['down', '--timeout', '30'], { timeoutMs: UP_TIMEOUT_MS });
  const volumes = owned.volumes.map((volume) => volume.Name);
  for (const volume of volumes) await docker(['volume', 'rm', volume]);
  return { containers: owned.containers.map((c) => c.Name.replace(/^\//, '')), volumes };
}
