// The local site code of `foliwake dev --remote` (remote-dev.ts). It is read from the working directory
// on every request, the way a code release reads it (site-code.ts readSiteCode): the hand-written
// components/components.json when the site has one, else the descriptor the engine generates from the
// block folders and site.yaml `blocks`; and the page templates of templates/<name>/.

import type { ServerResponse } from 'node:http';

import { DESCRIPTOR_PATH } from '@foliwake/release-formats/descriptor';
import { pageTemplate } from '@foliwake/release-formats/templates';

import { type SiteCode, readSiteCode } from '../content/site-code.js';
import type { DevProblem } from './dev-reload.js';
import { NotFound, decodeSegments, serveCodeFile } from './local-code.js';
import { DESCRIPTOR_URL, isTemplateAsset, isTemplateAssetPath, sendGeneratedDescriptor } from './site-code-routes.js';

/** The local descriptor as far as it can be read: htmlContract and component names. */
export interface LocalDescriptor {
  htmlContract: unknown;
  components: Record<string, unknown> | null;
  /** true when the engine generated it from the block folders (no hand-written file) */
  generated?: boolean;
}

/** The descriptor of the local site code as compatibility checks read it; null when there is none. */
export function localDescriptorOf(siteCode: Pick<SiteCode, 'descriptor' | 'generated'>): LocalDescriptor | null {
  const parsed: unknown = siteCode.descriptor;
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  const components =
    record.components !== null && typeof record.components === 'object' && !Array.isArray(record.components)
      ? (record.components as Record<string, unknown>)
      : null;
  return { htmlContract: record.htmlContract, components, generated: siteCode.generated };
}

/** How messages name the local descriptor: the file, or the block folders it is generated from. */
export function descriptorName(descriptor: LocalDescriptor | null): string {
  return descriptor?.generated ? 'the descriptor generated from components/' : DESCRIPTOR_PATH;
}

/** What the local shell of a remote page gets from the site code: its template, or why it has none. */
export function remoteTemplate(
  name: string | null,
  templates: SiteCode['templates'],
): { template: ReturnType<typeof pageTemplate>; problems: DevProblem[] } {
  if (name === null) return { template: null, problems: [] };
  const template = pageTemplate(name, templates);
  if (template !== null) return { template, problems: [] };
  const known = templates === null ? [] : Object.keys(templates.templates).sort();
  const problem: DevProblem = {
    file: `templates/${name}/`,
    line: null,
    column: null,
    code: 'TEMPLATE_UNKNOWN',
    message: `The remote page uses template ${JSON.stringify(name)}, but the local site code has no such template; ` +
      'the page is shown without it.',
    fix: `Add templates/${name}/${name}.json (local templates: ${known.join(', ') || 'none'}), ` +
      'or develop against content without it.',
  };
  return { template: null, problems: [problem] };
}

/**
 * Answers a request for site code that is not a plain file: the generated descriptor at
 * /components/components.json, and the assets of a declared template under /templates/.
 * A path shaped like a template asset (templates/<name>/…/<code file>) is never a remote page:
 * without a local template of that name it is a local 404, so it never reaches the remote origin.
 * Returns false, with nothing sent, for any other path (a hand-written descriptor is a plain file).
 * Paths are compared decoded, as classifyRemoteRoute decodes them.
 */
export async function serveSiteCode(
  res: ServerResponse,
  cwd: string,
  rawPath: string,
  method: string | undefined,
): Promise<boolean> {
  const segments = decodeSegments(rawPath);
  if (`/${segments.join('/')}` === DESCRIPTOR_URL) {
    return sendGeneratedDescriptor(res, await readSiteCode(cwd), method);
  }
  if (!isTemplateAssetPath(segments)) return false;
  if (!isTemplateAsset(segments, (await readSiteCode(cwd)).templates)) throw new NotFound();
  await serveCodeFile(res, cwd, 'templates', segments.slice(1), method);
  return true;
}
