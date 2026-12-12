// A site entry's content settings (`sources`): their problems, the resolved sources and the content root.
// Split out of src/sites/config.ts, which validates and resolves the whole entry.
import path from 'node:path';

import { type SourceConfig, formatSourceProblem, resolveSources } from '../sources/config.js';
import { LOCAL_MARKDOWN_ID } from '../sources/local-markdown/index.js';
import { withDataDigest } from '../sources/data-digest.js';

// A site names its content with `sources` only; a `contentRoot` key gets the fix.
const CONTENT_ROOT_FIX =
  'name the folder as a source instead: "sources": [{"id": "content", "plugin": "local-markdown", "owns": ["/"], ' +
  '"settings": {"root": "<folder>"}}]';

/** Problems of an entry's `sources` (and of a `contentRoot` it may still name), each prefixed with `where`. */
export function contentProblems(site: Record<string, unknown>, where: string, dir: string): string[] {
  if (site.contentRoot !== undefined) return [`${where}: "contentRoot" is not supported; ${CONTENT_ROOT_FIX}`];
  if (site.sources === undefined) return [`${where}: "sources" is required`];
  const resolved = resolveSources(site.sources, { configDir: dir });
  if (resolved.ok) return [];
  return resolved.problems.map((problem) => `${where}: ${formatSourceProblem(problem)}`);
}

/**
 * The resolved sources of a site whose shape the loader accepted. `dataExtensions`: the site's data setting
 * (src/sites/data-settings.ts dataExtensionsOption), part of every source's digest; absent: as they were.
 */
export function siteSources(
  siteId: string,
  sources: unknown,
  dir: string,
  data: { dataExtensions?: readonly string[] } = {},
): SourceConfig[] {
  const resolved = resolveSources(sources, { configDir: dir });
  if (!resolved.ok) throw new Error(`site ${siteId}: ${resolved.problems.map(formatSourceProblem).join('; ')}`);
  return withDataDigest(resolved.sources, data.dataExtensions);
}

/** Content root of a site: the folder of its only local-markdown source, else `<stateDir>/sources`. */
export function siteContentRoot(sources: SourceConfig[], state: string): string {
  const root = sources[0].settings.root;
  if (sources.length === 1 && sources[0].plugin === LOCAL_MARKDOWN_ID && typeof root === 'string') return root;
  return path.join(state, 'sources');
}
