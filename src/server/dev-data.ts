// Data files in `foliwake dev` (only on a site with the `data` setting): `/media/<path>` of a file a handler takes
// (src/files/handlers.ts) is served as it is, with its content type, once its path and bytes pass the same checks
// as a data link. Anything else under /media/ stays with the image route; a refused file is a 404.
import { readFile } from 'node:fs/promises';
import type { ServerResponse } from 'node:http';
import path from 'node:path';

import { findExactFile } from '../content/local-path.js';
import { type DataSettings, handlerFor } from '../files/handlers.js';
import { BASE_HEADERS, NotFound } from './local-code.js';

/** Whether `/media/<rest>` names a data file this site takes (decided by the extension alone). */
export function isDevDataRequest(data: DataSettings | null, rest: readonly string[]): data is DataSettings {
  const last = rest[rest.length - 1];
  if (data === null || last === undefined) return false;
  return handlerFor(path.posix.extname(last).toLowerCase(), data) !== null;
}

export interface DevDataRequest {
  contentRoot: string;
  data: DataSettings;
  /** The decoded segments below /media/. */
  rest: readonly string[];
  method: string | undefined;
}

/** Serves one data file; NotFound for a hidden, missing, oversized or invalid one. */
export async function serveDevData(res: ServerResponse, request: DevDataRequest): Promise<void> {
  const { bytes, contentType } = await readDataFile(request);
  res.writeHead(200, { ...BASE_HEADERS, 'Content-Type': contentType, 'Content-Length': bytes.length });
  res.end(request.method === 'HEAD' ? undefined : bytes);
}

async function readDataFile({ contentRoot, data, rest }: DevDataRequest) {
  if (rest.length === 0 || rest.some((segment) => segment === '' || segment.startsWith('.'))) throw new NotFound();
  const extension = path.posix.extname(rest[rest.length - 1]).toLowerCase();
  const handler = handlerFor(extension, data);
  const found = await findExactFile(contentRoot, rest);
  if (handler === null || !found.ok || found.size > handler.maxBytes) throw new NotFound();
  const bytes = await readFile(found.realPath);
  if (!handler.validate(bytes, JSON.stringify(rest.join('/'))).ok) throw new NotFound();
  return { bytes, contentType: handler.contentTypeOf(extension) };
}
