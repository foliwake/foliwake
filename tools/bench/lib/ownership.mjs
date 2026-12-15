// Ownership of a run's Docker resources, checked before every lifecycle step that changes them (start, stop,
// snapshot, restore, teardown) and before any request carries the run's token. A resource is the run's only
// when it carries the run's label, the run folder's marker names the run, and the service container mounts
// the run's data volume. The checks are pure functions of `docker inspect` answers, so they can be tested.
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { inspect, listByFilter } from './docker.mjs';

export const RUN_LABEL = 'dev.foliwake.bench.run';
export const projectOf = (runId) => `foliwake-bench-${runId}`;
export const dataVolumeOf = (run) => `${projectOf(run.id)}_data`;
export const serviceContainerOf = (run) => `${projectOf(run.id)}-foliwake-1`;
export const jaegerVolumeOf = (run) => `${projectOf(run.id)}_jaeger-data`;
export const markerFile = (dir) => path.join(dir, 'owner.json');

const labelsOf = (inspected) => inspected?.Config?.Labels ?? inspected?.Labels ?? {};

/** Problems with the run folder's marker. */
export function markerProblems(run, marker) {
  if (!marker) return ['the run folder has no owner marker'];
  const problems = [];
  if (marker.run !== run.id) problems.push(`the marker names run ${marker.run}`);
  if (marker.project !== projectOf(run.id)) problems.push(`the marker names project ${marker.project}`);
  return problems;
}

/**
 * Problems with the inspected resources of the run's project: those found by the Compose project label and
 * those inspected by their expected names (the service, the data and Jaeger volumes) must all carry the run's
 * label; a recreated volume under an expected name is not the run's.
 */
export function resourceProblems(run, resources, { complete = true } = {}) {
  const { containers, volumes, service, dataVolume, jaegerVolume } = resources;
  const problems = [];
  const byName = [service, dataVolume, jaegerVolume].filter(Boolean);
  const seen = new Set();
  for (const item of [...containers, ...volumes, ...byName]) {
    if (seen.has(item.Name)) continue;
    seen.add(item.Name);
    const name = item.Name?.replace(/^\//, '') ?? '?';
    if (labelsOf(item)[RUN_LABEL] !== run.id) problems.push(`${name} does not carry ${RUN_LABEL}=${run.id}`);
  }
  if (complete && !dataVolume) problems.push(`the data volume ${dataVolumeOf(run)} does not exist`);
  if (complete && !service) problems.push(`the service container ${serviceContainerOf(run)} does not exist`);
  const mount = service?.Mounts?.find((candidate) => candidate.Destination === '/data');
  if (service && (mount?.Type !== 'volume' || mount.Name !== dataVolumeOf(run))) {
    problems.push(`the service container does not mount ${dataVolumeOf(run)} at /data`);
  }
  return problems;
}

/** Problems with the service as the endpoint of the run's origin: running, published on loopback, the port. */
export function endpointProblems(run, service) {
  if (!service) return ['the service container does not exist'];
  const problems = [];
  if (!service.State?.Running) problems.push('the service container is not running');
  if (labelsOf(service)[RUN_LABEL] !== run.id) problems.push("the service container is not the run's");
  const bindings = service.NetworkSettings?.Ports?.['8080/tcp'] ?? [];
  const owns = bindings.some((b) => b.HostIp === '127.0.0.1' && b.HostPort === String(run.port));
  if (!owns) problems.push(`the service container does not publish 127.0.0.1:${run.port}`);
  return problems;
}

async function readMarker(dir) {
  return readFile(markerFile(dir), 'utf8').then(JSON.parse, () => null);
}

/** The inspected resources of the run's project (by Compose's project label), its service and data volume. */
async function inspectedResources(run) {
  const filter = `label=com.docker.compose.project=${projectOf(run.id)}`;
  const containers = await Promise.all((await listByFilter('container', filter)).map((n) => inspect('container', n)));
  const volumes = await Promise.all((await listByFilter('volume', filter)).map((n) => inspect('volume', n)));
  const service = await inspect('container', serviceContainerOf(run));
  const dataVolume = await inspect('volume', dataVolumeOf(run));
  const jaegerVolume = await inspect('volume', jaegerVolumeOf(run));
  const found = { containers: containers.filter(Boolean), volumes: volumes.filter(Boolean) };
  return { ...found, service, dataVolume, jaegerVolume };
}

function refuse(what, problems) {
  if (problems.length) throw new Error(`refusing ${what}: ${problems.join('; ')}`);
}

/**
 * Refuses `what` unless the marker and every resource of the project are the run's. `complete`: the service
 * container and the data volume must exist (false for teardown, which may follow a failed setup).
 */
export async function assertOwned(run, what, { complete = true } = {}) {
  refuse(what, markerProblems(run, await readMarker(run.dir)));
  const resources = await inspectedResources(run);
  refuse(what, resourceProblems(run, resources, { complete }));
  return resources;
}

/** How long one inspection of the endpoint is trusted. */
export const ENDPOINT_TTL_MS = 1000;

/**
 * A guard of authenticated traffic: `pin(identity, at)` records the container verified to serve the endpoint
 * (after the bench's own start), `check()` runs before every authenticated request and refuses once another
 * container, or none, serves it. `inspectIdentity()` gives { id, startedAt } of the endpoint, or null.
 *
 * It does not bind the credential to a connection. An inspection is trusted for ENDPOINT_TTL_MS from its
 * start: a replacement is noticed by the first check after that, and requests inside the window can still
 * reach the new listener. That is accepted for a throwaway token of a disposable loopback installation.
 * `check({ fresh: true })` ignores the window; it runs before each operation, outside its measured time.
 */
export function endpointGuard({ inspectIdentity, clock = () => performance.now() }) {
  let pinned = null;
  let checkedAt = -Infinity;
  return {
    pin(identity, at = clock()) {
      pinned = identity;
      checkedAt = at;
    },
    async check({ fresh = false } = {}) {
      const at = clock();
      if (!fresh && at - checkedAt < ENDPOINT_TTL_MS) return;
      const now = await inspectIdentity();
      if (!now) throw new Error('refusing authenticated traffic: the service is not running on its endpoint');
      if (!pinned || now.id !== pinned.id || now.startedAt !== pinned.startedAt) {
        throw new Error('refusing authenticated traffic: the endpoint was replaced since it was verified');
      }
      checkedAt = at;
    },
  };
}

const guards = new Map();

/** The run's identity as its endpoint: { id, startedAt } of its container, or null when it does not serve. */
async function endpointIdentity(run) {
  const service = await inspect('container', serviceContainerOf(run));
  if (endpointProblems(run, service).length) return null;
  return { id: service.Id, startedAt: service.State.StartedAt };
}

/** The run's guard (one per run in this process). */
export function guardOf(run) {
  if (!guards.has(run.id)) guards.set(run.id, endpointGuard({ inspectIdentity: () => endpointIdentity(run) }));
  return guards.get(run.id);
}

/** Refuses authenticated requests unless the run's own running container serves the origin's port; pins it. */
export async function assertEndpoint(run) {
  refuse('to send the token', markerProblems(run, await readMarker(run.dir)));
  const at = performance.now();
  const service = await inspect('container', serviceContainerOf(run));
  refuse('to send the token', endpointProblems(run, service));
  guardOf(run).pin({ id: service.Id, startedAt: service.State.StartedAt }, at);
}

/** Refuses `up` when anything of the project already exists (it would not be the new run's). */
export async function assertNothingExists(run) {
  const { containers, volumes, service, dataVolume, jaegerVolume } = await inspectedResources(run);
  const existing = [...containers, ...volumes, service, dataVolume, jaegerVolume].filter(Boolean);
  refuse('up', existing.length ? [`${existing.length} resource(s) of ${projectOf(run.id)} already exist`] : []);
}
