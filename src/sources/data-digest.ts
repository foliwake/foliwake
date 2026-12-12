// The data setting in a source's configuration digest: a site that turns data files on reads its pages again
// (its sources now offer data files). Only a site with the setting gets the wrapped digest; every other source keeps
// the digest it had, byte for byte.
import { digestRecord } from '../shared/canonical.js';
import type { SourceConfig } from './config.js';

/** The sources with the data extensions in their digests; the same sources when there are none. */
export function withDataDigest(sources: SourceConfig[], dataExtensions: readonly string[] | undefined): SourceConfig[] {
  if (dataExtensions === undefined) return sources;
  return sources.map((source) => withData(source, dataExtensions));
}

function withData(source: SourceConfig, dataExtensions: readonly string[]): SourceConfig {
  const wrap = (config: string) => digestRecord({ schema: 'source-config-data/1', config, dataExtensions });
  const readConfigDigest =
    source.readConfigDigest === undefined ? {} : { readConfigDigest: wrap(source.readConfigDigest) };
  return { ...source, configDigest: wrap(source.configDigest), ...readConfigDigest };
}
