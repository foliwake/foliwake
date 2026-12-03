// site.yaml as the site code reader (site-code.ts) takes it: its settings, or its problems as issues of the
// file; and its `blocks` entry merged into the descriptor the engine generates.
import type { BlocksEntry } from '@foliwake/release-formats/blocks-entry';
import {
  DEFAULT_SITE_CONFIG,
  SITE_FILE,
  type SiteConfig,
  parseSiteConfig,
} from '@foliwake/release-formats/site-config';

import type { CodeTree, SiteCodeIssue, SiteDescriptor } from './site-code.js';

/** The settings of site.yaml; the defaults with no file, or with an invalid one (its problems become issues). */
export async function readSiteSettings(tree: CodeTree, issues: SiteCodeIssue[]): Promise<SiteConfig> {
  if (!(await tree.isFile(SITE_FILE))) return DEFAULT_SITE_CONFIG;
  const { config, problems } = parseSiteConfig(await tree.readBytes(SITE_FILE));
  if (config) return config;
  for (const message of problems) {
    issues.push({ code: 'SITE_CONFIG_INVALID', pointer: '', message, fix: null, file: SITE_FILE });
  }
  return DEFAULT_SITE_CONFIG;
}

// site.yaml `blocks` goes into the descriptor the engine generates (a site without block folders gets one with
// no components). A hand-written components/components.json names its own `blocks`: one place, not two.
export function withSiteBlocks(
  descriptor: SiteDescriptor | null,
  isGenerated: boolean,
  blocks: BlocksEntry | null,
  htmlContract: number,
  issues: SiteCodeIssue[],
): SiteDescriptor | null {
  if (blocks === null) return descriptor;
  if (!isGenerated) {
    const message = 'site.yaml names `blocks`, but the site has a hand-written components/components.json.';
    const fix = 'Move `blocks` into components/components.json, or delete that file to let the engine generate it.';
    issues.push({ code: 'SITE_CONFIG_INVALID', pointer: '', message, fix, file: SITE_FILE });
    return descriptor;
  }
  return { ...(descriptor ?? { htmlContract, components: {} }), blocks };
}
