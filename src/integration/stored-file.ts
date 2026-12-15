// The plain answers of the review routes (server.ts): a line of text, or one stored code or media file, read whole.
import type { ServerResponse } from 'node:http';
import path from 'node:path';

import { CODE_ASSET_TYPES, codeFileHeaders } from '@foliwake/release-formats/code-files';

import { NOT_SENT_WHOLE, isSentInPartsOnly } from '../files/side-view.js';
import type { Store } from '../store/types.js';

const REVIEW_HEADERS = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'X-Robots-Tag': 'noindex',
};

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.woff2': 'font/woff2',
  ...CODE_ASSET_TYPES, // every font and image type a code release may hold (shared/code-files.ts)
};

export function sendText(
  res: ServerResponse,
  status: number,
  text: string,
  method: string,
  extra: Record<string, string> = {},
): void {
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', ...REVIEW_HEADERS, ...extra });
  res.end(method === 'HEAD' ? undefined : text);
}

/** One stored object, held whole; a file that delivery sends in parts only is refused before it is read. */
export async function sendStored(
  res: ServerResponse,
  method: string,
  store: Pick<Store, 'get' | 'head'>,
  key: string,
): Promise<void> {
  if (await isSentInPartsOnly(store, key)) return sendText(res, 403, NOT_SENT_WHOLE, method);
  const object = await store.get(key);
  if (object.status !== 'ok') return sendText(res, 404, 'Not found\n', method);
  const extension = path.extname(key).toLowerCase();
  res.writeHead(200, {
    ...codeFileHeaders(extension),
    'Content-Type': CONTENT_TYPES[extension] ?? 'application/octet-stream',
    ...REVIEW_HEADERS,
    'Content-Length': object.body.length,
  });
  res.end(method === 'HEAD' ? undefined : object.body);
}
