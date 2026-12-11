// Drive images in a git-markdown page and in readMedia: the media references of the art keys a page uses
// (every variant at `_art/<variant>/<key>.<ext>` relative to the page), and the bytes of an image below the
// Drive prefix or of an art key variant. Their revision is null: a Drive file is not part of the pinned commit.
import path from 'node:path';

import type { MediaReference, MediaResult, OperationContext, Origin, PageResult } from 'foliwake/plugin-api';
import { artReferences } from 'foliwake/plugin-helpers';

import { artHandle, parseArtHandle, type ArtKeys } from './art-keys.js';
import type { Problem, Read } from './drive-files.js';
import type { DriveImages } from './drive-images.js';
import { mediaFingerprint } from './fingerprints.js';
import { MEDIA_TYPES_FIX, mediaTypeOf } from './media-types.js';
import { lineOf } from './paths.js';
import type { PageItem, Scan } from './scan-types.js';
import type { SessionTools } from './session-tools.js';

/** Where readMedia takes a Drive image from: below the Drive prefix (`art`) or an art key variant (`keys`). */
export type DriveSource = { art?: DriveImages; keys?: ArtKeys };

type ArtTarget = { variant: string; key: string; file: string };
type MediaRequest = { scanId: string; nativeId: string; handle: string };

/** The variant and key of an art handle, with the file its variant resolved to, or null. */
async function artTargetOf(keys: ArtKeys, handle: string, op: OperationContext): Promise<ArtTarget | null> {
  const parsed = parseArtHandle(handle);
  if (!parsed) return null;
  const resolved = await keys.resolve(op, parsed.key);
  const variant = resolved.ok ? resolved.variants.find((v) => v.variant === parsed.variant) : undefined;
  return variant ? { ...parsed, file: variant.file } : null;
}

/** The bytes of a Drive image: an art key variant, or a path below the Drive prefix. */
function readExternal(
  from: DriveSource,
  target: ArtTarget | null,
  handle: string,
  op: OperationContext,
): Promise<Read> {
  const { maxMediaBytes } = op.limits;
  if (from.keys && target) return from.keys.read(op, target.variant, target.key, maxMediaBytes);
  if (from.art) return from.art.read(op, handle, maxMediaBytes);
  const unknown = { code: 'SOURCE_INVALID_OUTPUT', message: 'unknown media handle', fix: null };
  const problem = { ...unknown, retryable: false, retryAfterMs: null };
  return Promise.resolve({ ok: false as const, problem });
}

/** readMedia of a Drive image: below the Drive prefix (`art`), or an art key variant (`keys`). */
export async function readDriveMedia(
  tools: SessionTools,
  from: DriveSource,
  request: MediaRequest,
  op: OperationContext,
): Promise<MediaResult> {
  const scan = tools.scanOf(request.scanId);
  const file = tools.repoPath(request.handle);
  const users = scan.handles.get(request.handle);
  const origin = users?.get(request.nativeId) ?? tools.fileOrigin(file);
  const { nativeId } = request;
  const fail = (
    code: string,
    message: string,
    fix: string | null = null,
    retryable = false,
    retryAfterMs: number | null = null,
  ): MediaResult => ({
    kind: 'error',
    diagnostic: tools.diagnostic({ code, operation: 'readMedia', nativeId, message, retryable, fix, origin }),
    retryable,
    retryAfterMs,
  });
  const pre = tools.precheck(op);
  if (pre) return fail(pre.code, pre.message, null, pre.retryable);
  if (!users) return fail('SOURCE_INVALID_OUTPUT', 'unknown media handle');
  const target = from.keys ? await artTargetOf(from.keys, request.handle, op) : null;
  const mediaType = mediaTypeOf(target?.file ?? request.handle);
  if (!mediaType) return fail('CONTENT_IMAGE_TYPE', `${file} is not a supported image type`, MEDIA_TYPES_FIX);
  const read = await readExternal(from, target, request.handle, op);
  if (!read.ok) {
    const { code, message, fix, retryable, retryAfterMs } = read.problem;
    return fail(code, message, fix, retryable, retryAfterMs);
  }
  return { kind: 'ready', bytes: read.bytes, mediaType, revision: null };
}

/** The page error of an art key that cannot be used. */
function artPageError(tools: SessionTools, item: PageItem, problem: Problem, origin: Origin | null): PageResult {
  const { code, message, fix, retryable, retryAfterMs } = problem;
  const { nativeId } = item;
  const d = tools.diagnostic({ code, operation: 'readPage', nativeId, message, fix, retryable, origin });
  return { kind: 'error', nativeId, diagnostic: d, retryable, retryAfterMs };
}

/** Records that the page `nativeId` references `handle` at `origin` (readMedia ties its errors to it). */
export function recordUse(scan: Scan, handle: string, nativeId: string, origin: Origin | null): void {
  const users = scan.handles.get(handle) ?? new Map<string, Origin>();
  if (origin) users.set(nativeId, origin);
  scan.handles.set(handle, users);
}

/**
 * The media of the art keys a page uses: every variant of every key, at `_art/<variant>/<key>.<ext>`
 * relative to the page; or the page error of the first key that cannot be used, at its line.
 */
export async function artMediaOf(
  tools: SessionTools,
  scan: Scan,
  item: PageItem,
  page: { bytes: Uint8Array; text: string; authoringDefault: string | null },
  op: OperationContext,
): Promise<{ media: MediaReference[] } | { error: PageResult }> {
  const media: MediaReference[] = [];
  if (!scan.keys) return { media };
  const from = path.posix.dirname(item.path);
  for (const ref of artReferences(page.bytes, { authoringDefault: page.authoringDefault })) {
    const origin = tools.fileOrigin(item.file, lineOf(page.text, ref.reference));
    const resolved = await scan.keys.resolve(op, ref.key);
    if (!resolved.ok) return { error: artPageError(tools, item, resolved.problem, origin) };
    for (const variant of resolved.variants) {
      const handle = artHandle(variant.variant, ref.key);
      recordUse(scan, handle, item.nativeId, origin);
      const fingerprint = mediaFingerprint(variant.image);
      const name = path.posix.relative(from, variant.file);
      media.push({ name, handle, origin, ...(fingerprint === null ? {} : { fingerprint }) });
    }
  }
  return { media };
}
