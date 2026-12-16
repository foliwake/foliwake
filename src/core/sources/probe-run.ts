// The upstream half of `sources.probe`: the connection check and the listing of one source, each a
// bounded, read-only plugin session (src/sources/check-job.ts). No attempt, no lease, no snapshot,
// no binding. The listing opens the source's item cache (scoped by everything but its path rules),
// so the first sync after the source is saved finds the files it already read.
import { mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { CredentialProvider } from '../../credentials/provider.js';
import { type CheckOptions, checkSourceConnection } from '../../sources/check-job.js';
import type { SourceConfig } from '../../sources/config.js';
import { listSourceItems } from '../../sources/list-items.js';
import type { PluginRegistry } from '../../sources/registry.js';
import type { SourceSite } from '../../sources/snapshots.js';
import type { Scrub } from '../scrub.js';
import { messageScrub } from '../message-scrub.js';
import type { ProbeAnswer } from './probe-schema.js';

export interface ProbeJob {
  site: SourceSite;
  source: SourceConfig;
  registry: PluginRegistry;
  credentials: CredentialProvider;
  scrub: Scrub;
  /** For document paths, titles and names (src/core/scrub.ts fieldScrubberFor). */
  scrubField: Scrub;
  /** How the upstream is reached; absent: the public network (tests route to a local fake). */
  upstream?: UpstreamSeams;
}

export type UpstreamSeams = Pick<CheckOptions, 'network' | 'hostLedger'>;

const scratchDir = (): string => path.join(tmpdir(), `foliwake-probe-${process.getuid?.() ?? 'user'}`);

const optionsOf = (job: ProbeJob) => ({
  registry: job.registry,
  credentials: job.credentials,
  scratchDir: scratchDir(),
  cancelGraceMs: 2_000,
  ...job.upstream,
});

export async function probeConnection(job: ProbeJob): Promise<NonNullable<ProbeAnswer['connection']>> {
  const { scrub } = job;
  await mkdir(scratchDir(), { recursive: true, mode: 0o700 });
  const result = await checkSourceConnection(job.site, job.source.id, optionsOf(job));
  const scrubMessage = messageScrub(scrub);
  const problems = result.diagnostics.map((d) => ({
    code: d.code,
    severity: d.severity,
    message: scrubMessage(d.message),
    fix: d.fix === null ? null : scrubMessage(d.fix),
  }));
  const binding = result.binding === null ? null : scrub(result.binding);
  return { ok: result.ok, target: scrub(result.target), binding, problems };
}

/** The source as the listing reads it: without path rules, so no file is left out before the layout. */
function withoutRules(job: ProbeJob): SourceSite {
  const { mappings: _rules, ...source } = job.source;
  const sources = job.site.sources.map((other) => (other.id === source.id ? source : other));
  return { ...job.site, sources };
}

export async function probeListing(job: ProbeJob, max: number): Promise<NonNullable<ProbeAnswer['listing']>> {
  const { scrub, scrubField } = job;
  const listed = await listSourceItems(withoutRules(job), job.source.id, optionsOf(job));
  if (!listed.ok) {
    const problem = { code: listed.code, message: messageScrub(scrub)(listed.message), fix: null };
    return { ok: false, problem, total: 0, truncated: false, items: [] };
  }
  const items = listed.items.slice(0, max).map((item) => ({
    document: item.path === undefined ? null : scrubField(item.path),
    title: item.title === undefined ? null : scrubField(item.title),
    modifiedAt: item.modifiedAt ?? null,
    modifiedBy: item.modifiedBy ? scrubField(item.modifiedBy.name) : null,
  }));
  return { ok: true, problem: null, total: listed.items.length, truncated: listed.items.length > max, items };
}
