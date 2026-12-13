// The data setting in a source's configuration digest: a site that turns data files on reads its pages again
// (its sources now offer data files), and so does a site that changes a kind's limit (what a sync accepts changes).
// Only a site with the setting gets the wrapped digest, with `limits` only while one differs from the default;
// every other source keeps the digest it had, byte for byte.
import { digestRecord } from '../shared/canonical.js';
import type { SourceConfig } from './config.js';

/** What a source's digest records of the data setting: its extensions, and the limits that are not the default. */
export interface SourceData {
  dataExtensions?: readonly string[];
  dataLimits?: Readonly<Record<string, number>>;
}

/** The sources with the data setting in their digests; the same sources without it. */
export function withDataDigest(sources: SourceConfig[], data: SourceData): SourceConfig[] {
  const { dataExtensions, dataLimits } = data;
  if (dataExtensions === undefined) return sources;
  const recorded = { dataExtensions, ...(dataLimits ? { limits: dataLimits } : {}) };
  return sources.map((source) => withData(source, recorded));
}

function withData(source: SourceConfig, recorded: object): SourceConfig {
  const wrap = (config: string) => digestRecord({ schema: 'source-config-data/1', config, ...recorded });
  const readConfigDigest =
    source.readConfigDigest === undefined ? {} : { readConfigDigest: wrap(source.readConfigDigest) };
  return { ...source, configDigest: wrap(source.configDigest), ...readConfigDigest };
}
