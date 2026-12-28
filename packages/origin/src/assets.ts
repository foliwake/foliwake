// Committed code and media files, each behind its proof of eligibility.
import type { OutgoingHttpHeaders } from 'node:http';
import path from 'node:path';

import { type Digest, hexOf, sha256Hex } from '@foliwake/versioned-repository/canonical';
import type { GetResult } from '@foliwake/versioned-repository/store';
import { CODE_ASSET_TYPES, codeFileHeaders } from '@foliwake/release-formats/code-files';
import {
  DATA_FILE_TYPES,
  dataFileAcceptsRanges,
  dataFileHeaders,
  isRangesOnly,
  rangesOnlyAbove,
} from '@foliwake/release-formats/data-files';
import { downloadOnlyHeaders, isDownloadOnly, isNeverHeldWhole } from '@foliwake/release-formats/download-only';
import { IMMUTABLE_CACHE_CONTROL, MEDIA_FILE_NAME, UNSERVED_CODE_FILES, UNSERVED_CODE_FOLDERS } from './asset-urls.js';
import { type RequestBranch, answeredUnknownBranchOfAsset } from './branch-hosts.js';
import { hasRangeRequest, serveStreamedAsset } from './asset-streams.js';
import { answerAssetFromCache } from './cached-responses.js';
import { eligibleMediaKey, isLiveCodeEligible, isPreviewCodeEligible } from './eligibility.js';
import { NotFound, Unavailable } from './errors.js';
import type { HandlerState } from './handler-state.js';
import { assetSize, serveRangesOnlyAsset } from './ranges-only-assets.js';
import { RELEASE_ID_PATTERN, readCodeRelease, readObject } from './release-reads.js';
import { assetCacheKey } from './response-cache.js';
import { type Exchange, NO_STORE_TEXT_HEADERS, send } from './responses.js';

const CONTENT_TYPES: Readonly<Partial<Record<string, string>>> = {
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  // Inline reference images (content-components.md §3.7) are SVG media, served with the code SVG sandbox below.
  '.svg': 'image/svg+xml',
};

/** How an asset can be served without reading it: its hash comes from what it is named or listed by. */
type HashOfAsset = () => Promise<string>;

// Media of a data file type (a site's `files` setting) has the type of the data-file table, even `.json`.
function contentTypeOf(extension: string, isCodeFile: boolean): string {
  const codeType = isCodeFile ? CODE_ASSET_TYPES[extension] : undefined;
  const dataType = isCodeFile ? undefined : DATA_FILE_TYPES[extension];
  return dataType ?? CONTENT_TYPES[extension] ?? codeType ?? 'application/octet-stream';
}

// Concurrent requests for one asset share one read, so a burst holds its bytes once.
function sharedAssetRead(state: HandlerState, key: string): Promise<GetResult> {
  const reading = state.assetReads.get(key);
  if (reading) return reading;
  const newRead = readObject(state, key).finally(() => state.assetReads.delete(key));
  state.assetReads.set(key, newRead);
  return newRead;
}

// An SVG is sandboxed whether it is a code file or media (a reference image copied from code); a data
// archive is a download; a file that is only downloaded has the policy of its own (download-only.ts).
function assetHeaders(extension: string, isCodeFile: boolean): OutgoingHttpHeaders {
  const caching = { 'Cache-Control': IMMUTABLE_CACHE_CONTROL };
  if (isDownloadOnly(extension)) return downloadOnlyHeaders(caching);
  return {
    ...codeFileHeaders(extension),
    ...(isCodeFile ? {} : dataFileHeaders(extension)),
    'Content-Type': contentTypeOf(extension, isCodeFile),
    ...caching,
  };
}

// `isCodeFile`: a code release file — its fonts and images too (shared/code-files.ts), an SVG sandboxed.
async function serveAsset(
  state: HandlerState,
  exchange: Exchange,
  key: string,
  hashOf: HashOfAsset,
  proveEligible: () => Promise<boolean>,
  isCodeFile = false,
): Promise<void> {
  if (!(await proveEligible())) return send(state, exchange, 404, NO_STORE_TEXT_HEADERS, 'Not found\n');
  const extension = path.extname(key).toLowerCase();
  if (state.assetStreams) {
    const headers = assetHeaders(extension, isCodeFile);
    const ranges = acceptsRanges(extension, isCodeFile);
    return serveStreamedAsset(state, exchange, state.assetStreams, { key, hash: await hashOf(), headers, ranges });
  }
  // Never held in memory: refused before a byte of it is read. A file of a code release has no such rule.
  if (!isCodeFile && isNeverHeldWhole(key)) throw new Unavailable(`asset ${key}: this origin cannot stream a file`);
  const result = await sharedAssetRead(state, key);
  if (result.status !== 'ok') throw new Unavailable(`eligible asset ${key} is missing from the store`);
  const headers = {
    ...assetHeaders(extension, isCodeFile),
    ETag: `"${sha256Hex(result.body)}"`,
    'X-Content-Type-Options': 'nosniff',
    'Content-Length': result.body.length,
  };
  send(state, exchange, 200, headers, result.body);
}

// A data file whose delivery takes no ranges (data-files.ts) is sent whole; every other asset answers one range.
function acceptsRanges(extension: string, isCodeFile: boolean): boolean {
  return isCodeFile || dataFileAcceptsRanges(extension);
}

// A range is answered from the store and never stored, so it never looks in the cache either.
// `ranges`: false for a data file sent whole, which may come from the cache whatever its `Range`.
function answerAssetUnlessRange(state: HandlerState, exchange: Exchange, cacheKey: string, ranges = true) {
  if (state.assetStreams && ranges && hasRangeRequest(exchange)) return Promise.resolve(false);
  return answerAssetFromCache(state, exchange, cacheKey);
}

function isServableCodeFile(codeReleaseId: string, fileSegments: string[]): boolean {
  const filePath = fileSegments.join('/');
  const hasHiddenOrEmptySegment = fileSegments.some((segment) => segment === '' || segment.startsWith('.'));
  const isCodeRelease = RELEASE_ID_PATTERN.test(codeReleaseId) && codeReleaseId.startsWith('cd_');
  const unserved = UNSERVED_CODE_FILES.includes(filePath) || UNSERVED_CODE_FOLDERS.some((f) => filePath.startsWith(f));
  return isCodeRelease && filePath !== '' && !unserved && !hasHiddenOrEmptySegment;
}

/** GET/HEAD /code/<code release>/<file>. */
export async function serveCodeFile(
  state: HandlerState,
  exchange: Exchange,
  [, codeReleaseId, ...fileSegments]: string[],
  branch: RequestBranch,
): Promise<void> {
  if (!isServableCodeFile(codeReleaseId, fileSegments)) throw new NotFound();
  if (await answeredUnknownBranchOfAsset(state, exchange, branch)) return;
  const filePath = fileSegments.join('/');
  const key = `code/${codeReleaseId}/${filePath}`;
  const proveEligible =
    state.channel === 'preview'
      ? () => isPreviewCodeEligible(state, branch.label, codeReleaseId, filePath)
      : () => isLiveCodeEligible(state, codeReleaseId, filePath);
  if (await answerAssetUnlessRange(state, exchange, assetCacheKey(state.site, key))) return;
  const hashOf = async (): Promise<string> => {
    const { files } = await readCodeRelease(state, codeReleaseId);
    return hexOf(files[filePath] as Digest);
  };
  await serveAsset(state, exchange, key, hashOf, proveEligible, true);
}

/**
 * The keys a media file may be listed under on this channel, in the order they are tried: the shared
 * `media/<file>` (both channels, contract §2), and on preview also `preview/media/<file>`, which entries of
 * previews made before media keys were shared list.
 */
function mediaKeysOf(state: HandlerState, fileName: string): [string, ...string[]] {
  const shared = `media/${fileName}`;
  return state.layout.prefix === '' ? [shared] : [shared, `${state.layout.prefix}media/${fileName}`];
}

/**
 * Answers a file that is delivered by ranges only (ranges-only.ts); false when the request is for any other file.
 * It comes before the cache: eligibility, then the size, then the decision, and no cache entry is read or made.
 * A file that no release lists is the same 404 as ever, whatever its size.
 */
async function answeredByRangesOnly(
  state: HandlerState,
  exchange: Exchange,
  keys: readonly string[],
  hash: string,
): Promise<boolean> {
  const extension = path.extname(keys[0]).toLowerCase();
  if (rangesOnlyAbove(extension) === null) return false;
  const listed = await eligibleMediaKey(state, keys);
  if (listed === null) {
    send(state, exchange, 404, NO_STORE_TEXT_HEADERS, 'Not found\n');
    return true;
  }
  const size = await assetSize(state, listed);
  if (!isRangesOnly(extension, size)) return false;
  const asset = { key: listed, hash, headers: assetHeaders(extension, false) };
  await serveRangesOnlyAsset(state, exchange, asset, size);
  return true;
}

/** GET/HEAD /media/<hash>.<ext>. */
export async function serveMediaFile(
  state: HandlerState,
  exchange: Exchange,
  fileName: string,
  branch: RequestBranch,
): Promise<void> {
  if (!MEDIA_FILE_NAME.test(fileName)) throw new NotFound();
  const keys = mediaKeysOf(state, fileName);
  if (await answeredUnknownBranchOfAsset(state, exchange, branch)) return;
  const hash = fileName.slice(0, fileName.indexOf('.'));
  if (await answeredByRangesOnly(state, exchange, keys, hash)) return;
  const ranges = acceptsRanges(path.extname(fileName).toLowerCase(), false);
  if (await answerAssetUnlessRange(state, exchange, assetCacheKey(state.site, keys[0]), ranges)) return;
  const listed = await eligibleMediaKey(state, keys);
  await serveAsset(
    state,
    exchange,
    listed ?? keys[0],
    async () => hash,
    async () => listed !== null,
  );
}
