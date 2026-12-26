// `GET /api/sites/<site>/media/items/<id>/versions/<n>`: the original of one version of a catalog item, whole, with a
// sign-in key of somebody with `media.read` on the site (docs/contracts/media-catalog.md §8, §9). It is what `foliwake
// dev` shows the pictures of a linked folder from. The caller checks the SHA-256 it expects of the bytes.
import type { IncomingMessage, ServerResponse } from 'node:http';

import { refusal } from '../core/errors.js';
import { type OriginalRequest, readOriginal } from '../core/media/original.js';
import type { CoreRuntime } from '../core/runtime.js';
import { RateLimit } from '../shared/rate-limit.js';
import { type BearerGrants, bearerGrant, keyMarkOf } from './bearer-grant.js';
import { sendFilesFailure } from './files-failure.js';
import { sendOriginal } from './original-answer.js';
import { SECURITY_HEADERS } from './wire.js';

const ORIGINAL = /^\/api\/sites\/([^/]+)\/media\/items\/([a-z0-9_]{1,40})\/versions\/([1-9]\d{0,8})$/;

/** The procedure name a key class is asked about (key-classes.ts): an extension key may not read originals. */
const MEDIA_READ = 'media.read';

/** The original a path names; null for any other path. */
export function originalAsked(pathname: string): OriginalRequest | null {
  const match = ORIGINAL.exec(pathname);
  if (match === null) return null;
  const [, site, item, version] = match as unknown as [string, string, string, string];
  try {
    return { site: decodeURIComponent(site), item, version: Number(version) };
  } catch {
    return null;
  }
}

/** Requests of one key a minute: the first look at a page with some hundred pictures asks for each once. */
export const ORIGINALS_PER_MINUTE = 1200;

const FILE_HEADERS = {
  ...SECURITY_HEADERS,
  'content-type': 'application/octet-stream',
  'content-disposition': 'attachment',
};

export interface MediaRoutesOptions extends BearerGrants {
  runtime: CoreRuntime;
  perMinute?: number;
}

export function mediaRoutes({ runtime, perMinute = ORIGINALS_PER_MINUTE, ...keys }: MediaRoutesOptions) {
  const limit = new RateLimit(perMinute, 60_000);

  async function send(req: IncomingMessage, res: ServerResponse, request: OriginalRequest): Promise<void> {
    if (req.method !== 'GET') {
      res.setHeader('Allow', 'GET');
      throw refusal('BAD_REQUEST', 'invalid', 'An original is read with GET.');
    }
    const grant = bearerGrant(req, keys, MEDIA_READ);
    if (!limit.hit(keyMarkOf(req))) {
      throw refusal('RATE_LIMITED', 'busy', 'Too many requests for pictures from this key; wait a minute.');
    }
    await sendOriginal(res, {
      read: (signal) => readOriginal({ runtime, grant }, request, signal),
      headersOf: () => FILE_HEADERS,
    });
  }

  return async function handle(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<boolean> {
    const request = originalAsked(pathname);
    if (request === null) return false;
    await send(req, res, request).catch((error: unknown) => sendFilesFailure(req, res, error, runtime));
    return true;
  };
}
