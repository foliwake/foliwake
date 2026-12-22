// The image provider of `foliwake dev`: one long-lived local provider (decode validation memoised, variants cached
// on disk in the state folder), holding source images to the site's image limit (`files.limits.image`).
import type { ServerResponse } from 'node:http';
import path from 'node:path';

import { stateDir } from '@foliwake/release-formats/brand';

import type { DataSettings } from '../files/kinds.js';
import { imageLimitsOf } from '../files/size-limits.js';
import { createLocalMediaProvider } from '../media/index.js';
import { BASE_HEADERS, NotFound } from './local-code.js';

export function devMediaProvider(cwd: string, contentRoot: string, data: DataSettings | null | undefined) {
  const cacheDir = path.join(stateDir(cwd), 'cache', 'media');
  return createLocalMediaProvider({ contentRoot, cacheDir, limits: imageLimitsOf(data) });
}

type DevMedia = ReturnType<typeof devMediaProvider>;

/** Only generated variants are served (/media/<path>?w=<width>); original files never leave the working directory. */
export async function serveMediaVariant(
  res: ServerResponse,
  media: DevMedia,
  rest: readonly string[],
  query: URLSearchParams,
  method: string | undefined,
): Promise<void> {
  if (rest.length === 0 || rest.some((s) => s === '')) throw new NotFound();
  const width = Number(query.get('w'));
  if (!query.has('w') || !Number.isInteger(width) || width <= 0) throw new NotFound();
  const result = await media.variant({ relativePath: rest.join('/'), width });
  if (!result.ok) throw new NotFound();
  res.writeHead(200, { ...BASE_HEADERS, 'Content-Type': result.contentType, 'Content-Length': result.bytes.length });
  res.end(method === 'HEAD' ? undefined : result.bytes);
}
