// Site code answers shared by both dev page sources (local Markdown in server.ts and `--remote` in
// remote-dev.ts): the component descriptor the engine generates from the block folders, and the
// assets of a declared page template. A code release holds the same files (site-code.ts siteCodeOf).
import { readFile } from 'node:fs/promises';
import type { ServerResponse } from 'node:http';
import path from 'node:path';

import { isCodeExtension } from '@foliwake/release-formats/code-files';
import { DESCRIPTOR_PATH } from '@foliwake/release-formats/descriptor';
import { pageTemplate } from '@foliwake/release-formats/templates';

import type { SiteCode } from '../content/site-code.js';
import { BASE_HEADERS } from './local-code.js';

/** The URL the browser loader requests the component descriptor from. */
export const DESCRIPTOR_URL = `/${DESCRIPTOR_PATH}`;

/** Whether decoded request segments have the shape of a template asset: templates/<name>/…/<code file>. */
export function isTemplateAssetPath(segments: readonly string[]): boolean {
  const [first, , ...file] = segments;
  if (first !== 'templates' || file.length === 0) return false;
  return isCodeExtension(path.extname(file[file.length - 1]));
}

/**
 * Whether decoded request segments name a code file inside a declared template's folder.
 * `templates/` is not a reserved prefix, so a page may live under it: only such a file is
 * an asset, as in a code release.
 */
export function isTemplateAsset(segments: readonly string[], templates: unknown): boolean {
  if (!isTemplateAssetPath(segments)) return false;
  return pageTemplate(segments[1], templates) !== null;
}

/**
 * Answers the descriptor the engine generates from the block folders and site.yaml `blocks`.
 * Returns false, with nothing sent, when the site has a hand-written descriptor (served as a file)
 * or no descriptor is generated (neither a block folder nor site.yaml `blocks`).
 */
export function sendGeneratedDescriptor(res: ServerResponse, siteCode: SiteCode, method: string | undefined): boolean {
  if (!siteCode.generated || siteCode.descriptor === null) return false;
  const body = `${JSON.stringify(siteCode.descriptor, null, 2)}\n`;
  res.writeHead(200, { ...BASE_HEADERS, 'Content-Type': 'application/json; charset=utf-8' });
  res.end(method === 'HEAD' ? undefined : body);
  return true;
}

// components/components.json as parsed JSON; null when it is missing or not JSON
// (`check` and the loader report that, the shell just links no component CSS).
export async function readDescriptorFile(cwd: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path.join(cwd, DESCRIPTOR_PATH), 'utf8'));
  } catch {
    return null;
  }
}
