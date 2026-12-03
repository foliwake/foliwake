// `foliwake docker list` and `status`: what Docker says about each instance (labels, state,
// health, image, ports, the shown part of the environment) plus whether this computer has its
// settings folder. Secret values are never read into these reports: only "set" / "not set".
import { existsSync } from 'node:fs';

import type { DockerContext } from './context.js';
import { type ContainerInfo, type Instance, containerOf, dataVolume } from './instance.js';
import { printable } from './runner.js';
import { instanceDir, readEnvFile } from './settings-files.js';

export interface InstanceSummary {
  name: string;
  status: string;
  address: string | null;
  image: string | null;
  imageId: string | null;
  traces: string;
  jaegerUi: string | null;
  dataVolume: string | null;
}

const shortId = (id: string | null | undefined): string | null => (id ? id.replace(/^sha256:/, '').slice(0, 12) : null);

function stateOf(server: ContainerInfo | undefined): string {
  if (!server) return 'data only';
  if (server.state !== 'running') return server.state === 'exited' || server.state === 'created' ? 'stopped' : server.state;
  return server.health ? `running, ${server.health}` : 'running';
}

export function summarize(instance: Instance): InstanceSummary {
  const server = containerOf(instance, 'server');
  const jaeger = containerOf(instance, 'jaeger');
  const ui = jaeger?.ports.find((port) => port.containerPort === 16686);
  return {
    name: instance.name,
    status: stateOf(server),
    address: server?.env.publicOrigin ?? null,
    image: server?.image ?? null,
    imageId: shortId(server?.imageId),
    traces: server?.traces ?? 'none',
    jaegerUi: ui ? `http://${ui.host}:${ui.port}` : null,
    dataVolume: instance.volumes.find((volume) => volume.name === dataVolume(instance.name))?.name ?? null,
  };
}

/** A plain text table: each column as wide as its widest cell; Docker's text printable (runner.ts). */
export function table(cells: string[][]): string[] {
  const rows = cells.map((row) => row.map(printable));
  const widths = rows[0].map((_, column) => Math.max(...rows.map((row) => row[column].length)));
  return rows.map((row) => row.map((cell, column) => (column === row.length - 1 ? cell : cell.padEnd(widths[column]))).join('  ').trimEnd());
}

export function listLines(summaries: readonly InstanceSummary[]): string[] {
  if (!summaries.length) return ['No Foliwake instance on this Docker engine. `foliwake docker install` creates one.'];
  const rows = summaries.map((s) => [
    s.name,
    s.status,
    s.address ?? '—',
    s.image ? `${s.image} @${(s.imageId ?? '').slice(0, 7)}` : '—',
    s.traces === 'jaeger' && s.jaegerUi ? `Jaeger ${s.jaegerUi}` : s.status === 'data only' ? '—' : s.traces,
    (s.dataVolume ?? '—') + (s.status === 'data only' ? `  (removed; \`foliwake docker install ${s.name}\` reuses it)` : ''),
  ]);
  return table([['NAME', 'STATUS', 'ADDRESS', 'IMAGE', 'TRACES', 'DATA'], ...rows]);
}

export interface InstanceStatus extends InstanceSummary {
  startedAt: string | null;
  ports: string[];
  ownerEmail: string | null;
  storage: string;
  storageKey: 'set' | 'not set' | null;
  otlpEndpoint: string | null;
  otlpHeaders: 'set' | 'not set';
  previousImage: string | null;
  settings: string | null;
  cli: string | null;
  /** The instance's Varnish (`--cache varnish`): where the live sites are cached; null without one. */
  cache: string | null;
}

/** `Varnish http://<address>:<port>` of the instance's cache container, or null. */
function cacheText(instance: Instance): string | null {
  const port = containerOf(instance, 'cache')?.ports.find((published) => published.containerPort === 80);
  return port ? `Varnish http://${port.host}:${port.port} (live sites)` : null;
}

export async function instanceStatus(ctx: DockerContext, instance: Instance): Promise<InstanceStatus> {
  const server = containerOf(instance, 'server');
  const dir = instanceDir(ctx.env, instance.name);
  const files = existsSync(dir) ? await readEnvFile(ctx.env, instance.name) : null;
  const storageEndpoint = server?.env.storageEndpoint ?? null;
  return {
    ...summarize(instance),
    startedAt: server?.state === 'running' ? server.startedAt : null,
    ports: instance.containers.flatMap((container) =>
      container.ports.map((port) => `${port.host}:${port.port} → ${container.service}:${port.containerPort}`),
    ),
    ownerEmail: server?.env.ownerEmail ?? null,
    storage: storageEndpoint ?? (server ? `the data volume (${dataVolume(instance.name)})` : '—'),
    storageKey: storageEndpoint ? (server?.env.storageKeySet ? 'set' : 'not set') : null,
    otlpEndpoint: server?.env.otlpEndpoint ?? null,
    otlpHeaders: server?.env.otlpHeadersSet ? 'set' : 'not set',
    previousImage: files?.values.FOLIWAKE_PREVIOUS_IMAGE || null,
    settings: files ? dir : null,
    cli: server?.cli ?? null,
    cache: cacheText(instance),
  };
}

function tracesText(status: InstanceStatus): string {
  if (status.traces === 'jaeger') return `Jaeger ${status.jaegerUi ?? ''}`.trim();
  if (status.traces === 'external') return `OTLP ${status.otlpEndpoint ?? ''} (headers: ${status.otlpHeaders})`;
  return status.traces;
}

export function statusLines(status: InstanceStatus): string[] {
  const lines: Array<[string, string | null]> = [
    ['Status', status.status + (status.startedAt ? ` (since ${status.startedAt})` : '')],
    ['Address', status.address],
    ['Image', status.image ? `${status.image} @${status.imageId}` : null],
    ['Previous image', status.previousImage],
    ['Ports', status.ports.join(', ') || null],
    ['Owner', status.ownerEmail],
    ['Storage', status.storage],
    ['S3 key', status.storageKey],
    ['Traces', tracesText(status)],
    ['Cache', status.cache],
    ['Data volume', status.dataVolume],
    ['Settings', status.settings ?? '(files missing on this computer: start, stop, restart, logs, link and remove work; update and configure do not)'],
    ['Written by', status.cli ? `foliwake ${status.cli}` : null],
  ];
  const shown = lines.filter(([, value]) => value !== null).map(([key, value]) => `  ${key.padEnd(15)}${value}`);
  return [status.name, ...shown].map(printable);
}
