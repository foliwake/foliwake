// The files of the media catalog that pages link, in `foliwake dev` (docs/contracts/media-catalog.md §6.2): recordings,
// tables, map layers, indexed files and files that are only downloaded, at the address they have on the site,
// `/media/<sha256>.<ext>`. Only a file that a page of the present site links is sent, and only while its server, site
// and sign-in still stand for it (dev-site.ts); it comes from this computer (dev-linked-cache.ts), with the ranges and
// headers an origin gives its kind. What cannot be sent is said to the browser and, once, in the terminal.
import type { IncomingHttpHeaders, OutgoingHttpHeaders, ServerResponse } from 'node:http';

import { assetKeyOf } from '@foliwake/origin/asset-urls';
import {
  DATA_FILE_TYPES,
  dataFileAcceptsRanges,
  dataFileHeaders,
  isRangesOnly,
} from '@foliwake/release-formats/data-files';
import { downloadOnlyHeaders } from '@foliwake/release-formats/download-only';

import type { LocalFile } from '../catalog/index.js';
import type { AssetVersion } from '../content/page-assets.js';
import { FETCHED_MAX_BYTES, type HeldFile, TooLargeToFetch, linkedCache } from './dev-linked-cache.js';
import { type DevRangedFile, answerDevFile, refusedByForm } from './dev-ranges.js';
import { BASE_HEADERS } from './local-code.js';

/** What an address says of a file. */
export type LinkedName = Pick<AssetVersion, 'sha256' | 'ext'>;

/** The file of this name when the present site links it; else null. */
export type LinkedFileOf = (name: LinkedName) => Promise<LocalFile | null>;

export interface LinkedRequest {
  path: string;
  method: string | undefined;
  headers: IncomingHttpHeaders;
}

export interface DevLinkedFiles {
  /** Answers a request for a file that `fileOf` has now; false for any other path. */
  serve(res: ServerResponse, request: LinkedRequest, fileOf: LinkedFileOf): Promise<boolean>;
  /** Ends what is being fetched; settles once nothing of it is left. */
  stop(): Promise<void>;
}

const MEDIA_KEY = /^media\/([0-9a-f]{64})\.([a-z0-9]+)$/;

function linkedName(path: string): LinkedName | null {
  const key = MEDIA_KEY.exec(assetKeyOf(path) ?? '');
  return key && { sha256: key[1]!, ext: key[2]! };
}

/** The headers of a file and how it is sent. A format this engine does not know is only downloaded, whatever it is. */
function deliveryOf({ ext, bytes }: AssetVersion): Omit<DevRangedFile, keyof HeldFile | 'size' | 'sha256'> {
  const extension = `.${ext}`;
  const type = DATA_FILE_TYPES[extension];
  if (type === undefined) {
    const policy: OutgoingHttpHeaders = downloadOnlyHeaders();
    return { headers: policy, refusalHeaders: policy };
  }
  return {
    headers: { ...dataFileHeaders(extension), 'Content-Type': type },
    ranges: dataFileAcceptsRanges(extension),
    rangesOnly: isRangesOnly(extension, bytes),
  };
}

const megabytes = (bytes: number): string => `${Math.ceil(bytes / 1_000_000)} MB`;

const tooLargeText = ({ name, version }: LocalFile): string =>
  `asset:${name} (${megabytes(version.bytes)}) is not on this computer, and files over ` +
  `${megabytes(FETCHED_MAX_BYTES)} are not downloaded by themselves. ` +
  `Download it: foliwake asset fetch --item ${name}`;

const failedText = ({ name }: LocalFile, error: unknown): string =>
  `asset:${name} cannot be sent: ${error instanceof Error ? error.message : String(error)}. ` +
  'Load the page again to try once more.';

/** Why a file is not sent: 503 when the author can bring it here, 502 when its server did not give it. */
function refusalOf(file: LocalFile, error: unknown): { status: number; text: string } {
  if (error instanceof TooLargeToFetch) return { status: 503, text: tooLargeText(file) };
  return { status: 502, text: failedText(file, error) };
}

function sendText(res: ServerResponse, status: number, text: string, method: string | undefined): void {
  const body = Buffer.from(`${text}\n`, 'utf8');
  const headers = { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': body.length };
  res.writeHead(status, { ...BASE_HEADERS, ...headers });
  res.end(method === 'HEAD' ? undefined : body);
}

export function devLinkedFiles(log: (text: string) => void): DevLinkedFiles {
  const cache = linkedCache();
  let isStopped = false;
  /** What the terminal was told of each file last, by SHA-256: a player asks again and again. */
  const told = new Map<string, string>();

  function tell({ version }: LocalFile, text: string): void {
    if (isStopped || told.get(version.sha256) === text) return;
    told.set(version.sha256, text);
    log(text);
  }

  async function send(res: ServerResponse, file: LocalFile, request: LinkedRequest): Promise<void> {
    const { version } = file;
    const delivery = deliveryOf(version);
    if (delivery.rangesOnly && refusedByForm(res, request, version.bytes)) return;
    let held: HeldFile;
    try {
      held = await cache.open(file);
    } catch (error) {
      const { status, text } = refusalOf(file, error);
      tell(file, text);
      return sendText(res, status, text, request.method);
    }
    told.delete(version.sha256);
    await answerDevFile(res, request, { ...held, ...delivery, size: version.bytes, sha256: version.sha256 });
  }

  return {
    async serve(res, request, fileOf) {
      const name = linkedName(request.path);
      const file = name && (await fileOf(name));
      if (file === null) return false;
      await send(res, file, request);
      return true;
    },
    stop() {
      isStopped = true;
      return cache.stop();
    },
  };
}
