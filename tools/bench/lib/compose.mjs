// The bench installation: the standard Docker package (deploy/docker/compose.yaml with its observability
// overlay), unchanged, under a Compose project of its own (`foliwake-bench-<run id>`), with its own volumes,
// loopback ports and environment file. The bench's override only adds labels, environment variables the
// package leaves unset, and `restart: "no"`. Teardown removes only what carries this run's label.
import { chmod, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { docker, labelOf, listByFilter } from './docker.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const PACKAGE_FILES = ['deploy/docker/compose.yaml', 'deploy/docker/compose.observability.yaml'];
export const RUN_LABEL = 'dev.foliwake.bench.run';
const UP_TIMEOUT_MS = 300_000;

/** The project's name for a run ID. */
export const projectOf = (runId) => `foliwake-bench-${runId}`;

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
    "    restart: 'no'",
    'volumes:',
    `  data: { labels: ${label} }`,
    `  jaeger-data: { labels: ${label} }`,
    '',
  ].join('\n');
}

/** The package's variables for this project: the pinned image, loopback ports, the owner address. */
function envFile(run) {
  const values = {
    COMPOSE_PROJECT_NAME: projectOf(run.id),
    FOLIWAKE_IMAGE: run.image.id,
    FOLIWAKE_BIND: '127.0.0.1',
    FOLIWAKE_HOST_PORT: String(run.port),
    FOLIWAKE_PUBLIC_ORIGIN: run.origin,
    FOLIWAKE_OWNER_EMAIL: 'bench-owner@example.com',
    JAEGER_UI_PORT: String(run.jaegerPort),
    JAEGER_MAX_TRACES: String(run.jaegerMaxTraces),
  };
  return `${Object.entries(values)
    .map(([name, value]) => `${name}=${value}`)
    .join('\n')}\n`;
}

/** Writes the override and the environment file into the run folder. */
export async function writeProjectFiles(run) {
  await writeFile(path.join(run.dir, 'compose.override.yaml'), overrideYaml(run));
  const env = path.join(run.dir, 'compose.env');
  await writeFile(env, envFile(run), { mode: 0o600 });
  await chmod(env, 0o600);
}

/** `docker compose` arguments for this run's project, before the subcommand. */
function composeArgs(run) {
  const files = PACKAGE_FILES.flatMap((file) => ['-f', path.join(REPO, file)]);
  return [
    'compose',
    '-p',
    projectOf(run.id),
    '--env-file',
    path.join(run.dir, 'compose.env'),
    ...files,
    '-f',
    path.join(run.dir, 'compose.override.yaml'),
    '--profile',
    'observability',
  ];
}

/** Runs one `docker compose` subcommand of this project. */
export const compose = (run, args, options = {}) => docker([...composeArgs(run), ...args], options);

/**
 * Starts the project from the pinned image and waits until it is healthy. It never builds; it pulls only a
 * pinned image that is missing (Jaeger's, by digest).
 */
export async function composeUp(run) {
  const args = ['up', '-d', '--wait', '--wait-timeout', '240', '--pull', 'missing', '--no-build'];
  await compose(run, args, { timeoutMs: UP_TIMEOUT_MS });
}

/** The server's log since it was created. */
export const serverLogs = (run) => compose(run, ['logs', '--no-color', '--no-log-prefix', 'foliwake']);

/** The data volume's name, as Compose names it. */
export const dataVolumeOf = (run) => `${projectOf(run.id)}_data`;

/** Every container and volume of the project; refuses when one lacks this run's label. */
async function ownedResources(run) {
  const project = `label=com.docker.compose.project=${projectOf(run.id)}`;
  const containers = await listByFilter('container', project);
  const volumes = await listByFilter('volume', project);
  for (const [kind, names] of [
    ['container', containers],
    ['volume', volumes],
  ]) {
    for (const name of names) {
      if ((await labelOf(kind, name, RUN_LABEL)) !== run.id) {
        throw new Error(`refusing teardown: ${kind} ${name} does not carry ${RUN_LABEL}=${run.id}`);
      }
    }
  }
  return { containers, volumes };
}

/** Removes the project's containers and volumes, only when every one of them is this run's. */
export async function composeDown(run) {
  const owned = await ownedResources(run);
  await compose(run, ['down', '--timeout', '30'], { timeoutMs: UP_TIMEOUT_MS });
  for (const volume of owned.volumes) await docker(['volume', 'rm', volume]);
  return owned;
}
