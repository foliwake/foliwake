// The image provider of `foliwake dev`: one long-lived local provider (decode validation memoised, variants cached
// on disk in the state folder), holding source images to the site's image limit (`files.limits.image`).
import type { ServerResponse } from 'node:http';
import path from 'node:path';

import { stateDir } from '@foliwake/release-formats/brand';
import { codeFileHeaders } from '@foliwake/release-formats/code-files';

import type { DataSettings } from '../files/kinds.js';
import { imageLimitsOf } from '../files/size-limits.js';
import { type PictureExtension, type VariantResult, createLocalMediaProvider } from '../media/index.js';
import { BASE_HEADERS, NotFound } from './local-code.js';

export function devMediaProvider(cwd: string, contentRoot: string, data: DataSettings | null | undefined) {
  const cacheDir = path.join(stateDir(cwd), 'cache', 'media');
  return createLocalMediaProvider({ contentRoot, cacheDir, limits: imageLimitsOf(data) });
}

type DevMedia = ReturnType<typeof devMediaProvider>;

/** The width an address asks for (`?w=<width>`). */
function widthOf(query: URLSearchParams): number {
  const width = Number(query.get('w'));
  if (!query.has('w') || !Number.isInteger(width) || width <= 0) throw new NotFound();
  return width;
}

function sendVariant(res: ServerResponse, result: VariantResult, method: string | undefined): void {
  if (!result.ok) throw new NotFound();
  const { bytes, contentType, ext } = result;
  const headers = { ...codeFileHeaders(ext), 'Content-Type': contentType, 'Content-Length': bytes.length };
  res.writeHead(200, { ...BASE_HEADERS, ...headers });
  res.end(method === 'HEAD' ? undefined : bytes);
}

/** Only generated variants are served (/media/<path>?w=<width>); original files never leave the working directory. */
export async function serveMediaVariant(
  res: ServerResponse,
  media: DevMedia,
  rest: readonly string[],
  query: URLSearchParams,
  method: string | undefined,
): Promise<void> {
  if (rest.length === 0 || rest.some((s) => s === '')) throw new NotFound();
  const width = widthOf(query);
  sendVariant(res, await media.variant({ relativePath: rest.join('/'), width }), method);
}

/** The same for a picture that is no file of the content root; `ext` with the dot. */
export async function serveVariantOfBytes(
  res: ServerResponse,
  media: DevMedia,
  { bytes, ext }: { bytes: Buffer; ext: PictureExtension },
  query: URLSearchParams,
  method: string | undefined,
): Promise<void> {
  const width = widthOf(query);
  sendVariant(res, await media.variantOfBytes({ bytes, ext, width }), method);
}
