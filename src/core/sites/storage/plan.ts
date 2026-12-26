// `sites.moveStoragePlan`: what a move of the site's storage would copy and where (the installation's owner
// only; it reads, it writes nothing). One listing of the current storage gives the numbers; the target is
// resolved as the site would have it; `problem` says why the move would be refused now. The target check
// itself is `sites.checkStorageTarget` (it writes test files); the move runs it again when accepted.
import type { z } from 'zod';

import { isMovedKey } from '../../../operations/storage-move/records.js';
import { type MoveRun, unfinishedRun } from '../../../operations/storage-move/move-runs.js';
import { withMoveStore } from '../../../operations/storage-move/move-store.js';
import { fileBucketRoot } from '../../../sites/storage-config.js';
import { MAX_COUNT_PAGES, bucketAdmin } from '../../../store/bucket-admin.js';
import { toCoreFailure, type CoreError } from '../../errors.js';
import { openOperationTable } from '../../operations/table.js';
import type { CoreContext } from '../../trpc.js';
import { requireOwner } from '../reset-storage.js';
import { hasFounding } from '../../../catalog/index.js';
import { storageError } from './errors.js';
import { fingerprintOf, requireMovable } from './move.js';
import { storeConfigOf } from './move-places.js';
import { keepsOldCopy } from './moving.js';
import type { MoveStoragePlan, moveStoragePlanInput } from './move-schemas.js';
import { kindOf, siteWithStorage, type SiteWithStorage } from './place.js';
import { type ResolvedTarget, resolveTarget } from './target.js';

const BRANCH_REF = /^branches\/[^/]+\/ref\.json$/;

interface Listing {
  objects: number;
  bytes: number;
  truncated: boolean;
  largest: number;
  includes: MoveStoragePlan['includes'];
}

function emptyListing(): Listing {
  const includes = { live: false, preview: false, branchPreviews: 0, media: 0, codeReleases: 0, releases: 0 };
  return { objects: 0, bytes: 0, truncated: false, largest: 0, includes };
}

function countKey(listing: Listing, key: string, size: number): void {
  listing.objects += 1;
  listing.bytes += size;
  listing.largest = Math.max(listing.largest, size);
  const { includes } = listing;
  if (key === 'refs/live.json') includes.live = true;
  if (key === 'refs/preview.json') includes.preview = true;
  if (BRANCH_REF.test(key)) includes.branchPreviews += 1;
  if (key.startsWith('media/')) includes.media += 1;
  if (key.startsWith('code-releases/')) includes.codeReleases += 1;
  if (key.startsWith('site-releases/')) includes.releases += 1;
}

/** One listing of the current storage (at most MAX_COUNT_PAGES pages). */
async function listCurrent(current: SiteWithStorage): Promise<Listing> {
  const listing = emptyListing();
  let pages = 0;
  for await (const page of bucketAdmin(storeConfigOf(current)).list()) {
    for (const item of page) if (isMovedKey(item.key)) countKey(listing, item.key, item.size);
    pages += 1;
    if (pages >= MAX_COUNT_PAGES) {
      listing.truncated = true;
      break;
    }
  }
  return listing;
}

function placeOf(site: SiteWithStorage): MoveStoragePlan['from'] {
  const kind = kindOf(site);
  const { endpoint, bucket } = site.store;
  if (kind === 'local') return { kind, folder: fileBucketRoot(endpoint, bucket) };
  return { kind, endpoint, bucket };
}

function warningsOf(from: SiteWithStorage, to: SiteWithStorage): MoveStoragePlan['warnings'] {
  const warnings: MoveStoragePlan['warnings'] = [];
  if (kindOf(from) === 'r2') {
    const message =
      'If a Cloudflare Worker serves this site, it keeps reading the old bucket until its settings change.';
    warnings.push({ code: 'WORKER_MAY_READ_OLD_BUCKET', message });
  }
  if (kindOf(to) === 's3') {
    const message = 'Every file is read back from AWS S3 to check it; AWS bills that traffic.';
    warnings.push({ code: 'VERIFY_READS_BACK', message });
  }
  return warnings;
}

function resumeOf(run: MoveRun | null): MoveStoragePlan['resume'] {
  if (!run) return null;
  const total = run.objectsTotal ?? 0;
  return { move: run.id, copied: run.objectsCopied, total, failedAt: run.error?.at ?? null };
}

async function unfinishedOperations(current: SiteWithStorage): Promise<number> {
  const table = await openOperationTable(current.dbPath);
  try {
    return table.unfinished(current.id).length;
  } finally {
    table.close();
  }
}

/** Why the move would be refused now, short of the target check; null when it would not. */
async function problemOf(ctx: CoreContext, siteId: string, resolved: ResolvedTarget, run: MoveRun | null) {
  const to = resolved.candidate;
  try {
    await requireMovable(ctx, siteId);
  } catch (error) {
    return toCoreFailure(error).coreError;
  }
  if (run) return storageError('STORAGE_MOVING');
  // A move back goes onto the kept old copy (resolving it refused a site that keeps none).
  if (!resolved.ontoPrevious && (await keepsOldCopy(to.dbPath, siteId))) return storageError('STORAGE_PREVIOUS_KEPT');
  const wasUsed = await withMoveStore(to.dbPath, ({ db }) => hasFounding(db, to.storageTarget));
  if (wasUsed) return storageError('STORAGE_TARGET_USED');
  return to.missingCredentials.length > 0 ? storageError('STORAGE_KEYS_MISSING') : null;
}

export async function moveStoragePlan(
  ctx: CoreContext,
  input: z.output<typeof moveStoragePlanInput>,
): Promise<MoveStoragePlan> {
  const site = await requireOwner(ctx, input.site, 'site.move-storage');
  const current = await siteWithStorage(ctx.runtime, site.id);
  const resolved = await resolveTarget(ctx.runtime, current, input.target);
  const { candidate } = resolved;
  const run = await withMoveStore(current.dbPath, ({ db }) => unfinishedRun(db, site.id));
  const listing = await listCurrent(current);
  const problem: CoreError | null = await problemOf(ctx, site.id, resolved, run);
  return {
    site: site.id,
    confirm: site.id,
    expect: { from: fingerprintOf(current) },
    from: placeOf(current),
    to: placeOf(candidate),
    objects: listing.objects,
    bytes: listing.bytes,
    truncated: listing.truncated,
    includes: listing.includes,
    largestObjectBytes: listing.largest,
    unfinishedOperations: await unfinishedOperations(current),
    ontoPrevious: resolved.ontoPrevious,
    resume: resumeOf(run),
    warnings: warningsOf(current, candidate),
    problem,
  };
}
