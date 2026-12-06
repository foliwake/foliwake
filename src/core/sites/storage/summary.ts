// `sites.storageSummary`: where the site's releases are kept, how much they are, the last check, the old copy
// a move kept, and whether the storage can be moved now. Organisation admins see the kind, usage, last check
// and the old copy's kind and size; the installation's owner also sees the bucket, the address and the names
// of the key variables (never their values).
import { awsRegionOf, signingRegion } from '../../../shared/storage-kind.js';
import { readStorageFacts, type StorageUsage } from '../../../operations/storage-move/ledger.js';
import { fileBucketRoot } from '../../../sites/storage-config.js';
import { bucketAdmin } from '../../../store/bucket-admin.js';
import { type CoreError, refusal } from '../../errors.js';
import { requireGrant, requireSiteAccess } from '../../grants.js';
import type { CoreRuntime } from '../../runtime.js';
import type { CoreContext } from '../../trpc.js';
import { diagnosticOf } from '../../../operations/storage-move/provider-answer.js';
import { storageError } from './errors.js';
import { isMoving, keepsOldCopy } from './moving.js';
import { previousOf } from './previous.js';
import {
  type KeyNames,
  countUsage,
  keyNamesOf,
  kindOf,
  missingVariables,
  siteWithStorage,
  type SiteWithStorage,
} from './place.js';
import type { StorageSummary } from './schemas.js';

const ownerOnly = (): CoreError =>
  refusal('INSTALLATION_REQUIRED', 'forbidden', "Only the installation's owner may move a site's storage.").coreError;

/** Why this runtime cannot move the site's storage now; null when it can. */
async function moveUnavailable(runtime: CoreRuntime, site: SiteWithStorage): Promise<CoreError | null> {
  if (!runtime.candidateSiteSettings) return storageError('STORAGE_MOVE_UNAVAILABLE');
  const inDatabase = runtime.siteEntries !== undefined && (await runtime.siteEntries.available());
  if (!inDatabase) return storageError('SITES_IN_FILE');
  if (await isMoving(site.dbPath, site.id)) return storageError('STORAGE_MOVING');
  return (await keepsOldCopy(site.dbPath, site.id)) ? storageError('STORAGE_PREVIOUS_KEPT') : null;
}

const R2_ACCOUNT = /^([0-9a-f]{32})\.r2\.cloudflarestorage\.com$/i;

function addressOf(site: SiteWithStorage): Partial<StorageSummary> {
  const { endpoint, bucket } = site.store;
  const kind = kindOf(site);
  if (kind === 'local') return { folder: fileBucketRoot(endpoint, bucket) };
  const region = signingRegion(site.store) ?? undefined;
  const accountId = kind === 'r2' ? R2_ACCOUNT.exec(new URL(endpoint).hostname)?.[1] : undefined;
  const awsRegion = kind === 's3' ? (awsRegionOf(endpoint) ?? region) : region;
  return { endpoint, bucket, ...(awsRegion ? { region: awsRegion } : {}), ...(accountId ? { accountId } : {}) };
}

function keysOf(site: SiteWithStorage, names: KeyNames): Partial<StorageSummary> {
  if (kindOf(site) === 'local') return { keys: null };
  const missing = missingVariables(site, names);
  const keys = {
    keyId: missing.includes('keyIdEnv') ? ('missing' as const) : ('set' as const),
    secret: missing.includes('secretEnv') ? ('missing' as const) : ('set' as const),
  };
  const named = {
    ...(names.keyIdEnv ? { keyIdEnv: names.keyIdEnv } : {}),
    ...(names.secretEnv ? { secretEnv: names.secretEnv } : {}),
  };
  return { keys, ...named };
}

async function localFacts(
  site: SiteWithStorage,
  runtime: CoreRuntime,
): Promise<{ usage: StorageUsage | null; freeBytes?: number }> {
  try {
    const admin = bucketAdmin({ ...site.store, accessKeyId: '', secretAccessKey: '' });
    const free = await admin.freeBytes();
    return { usage: await countUsage(site), ...(free === null ? {} : { freeBytes: free }) };
  } catch (error) {
    runtime.logDetail(`storage summary of ${site.id}: ${diagnosticOf('count', error)}`);
    return { usage: null };
  }
}

/** The summary; details only for the installation's owner. */
export async function storageSummary(ctx: CoreContext, siteId: string): Promise<StorageSummary> {
  const { runtime } = ctx;
  const access = await requireSiteAccess(ctx, siteId, 'site.admin');
  const site = await siteWithStorage(runtime, access.id);
  const kind = kindOf(site);
  const facts = await readStorageFacts(site.dbPath, site.id);
  const local = kind === 'local' ? await localFacts(site, runtime) : { usage: facts.usage };
  const owner = requireGrant(ctx.grant).installation;
  const previous = await previousOf(runtime, site, owner);
  const shared = { site: site.id, kind, lastCheck: facts.lastCheck, previous };
  if (!owner) {
    return {
      ...shared,
      details: 'hidden',
      usage: local.usage,
      keys: null,
      canMove: false,
      moveUnavailable: ownerOnly(),
    };
  }
  const unavailable = await moveUnavailable(runtime, site);
  const move = unavailable ? { canMove: false, moveUnavailable: unavailable } : { canMove: true };
  const details = { ...addressOf(site), ...keysOf(site, await keyNamesOf(runtime, site.id)) };
  return { ...shared, ...local, ...details, details: 'shown', keys: details.keys ?? null, ...move };
}
