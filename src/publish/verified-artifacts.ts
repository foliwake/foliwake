// The verifications of prepared code releases that this process keeps for a while, moved from code-artifact.ts:
// verifyCodeArtifact checks a release against the store (code-artifact.ts readCodeArtifact) or reuses such a check,
// and any integrity failure the store shows forgets them.
import { SETTINGS_READER_LEVEL } from '@foliwake/release-formats/site-settings';
import { onStoreIntegrityFailure, storeIdentity } from '@foliwake/versioned-repository/store';

import { count, phase } from '../observability/timings.js';
import type { Store } from '../store/types.js';
import { type CodeArtifact, readCodeArtifact } from './code-artifact.js';
import { type CodeReleaseId, codeFileKey, codeReleaseKey } from './records.js';

// Verified artifacts of this process: code releases are content-addressed, created only once and
// never rewritten or deleted, so a release verified moments ago against the same store
// configuration (storeIdentity) is the same release. Reused for VERIFIED_TTL_MS by the steps that
// only read it (the rebuild and review of a deploy); a step that makes code live passes
// `reuse: false` and checks every file again. Failures are not kept, and any integrity failure the
// store shows (integrity-events.ts, or a failed verification) forgets every artifact of that store.
const VERIFIED_TTL_MS = 10 * 60 * 1000;
const MAX_VERIFIED = 64;
const verifiedArtifacts = new Map<string, { at: number; artifact: Promise<CodeArtifact> }>();

function artifactKey(identity: string, cdId: CodeReleaseId) {
  return `${identity}\0${SETTINGS_READER_LEVEL}\0${cdId}`;
}

/** Keeps a verification as the newest; over MAX_VERIFIED the oldest goes. */
function keepVerified(key: string, artifact: Promise<CodeArtifact>): void {
  verifiedArtifacts.delete(key);
  verifiedArtifacts.set(key, { at: Date.now(), artifact });
  if (verifiedArtifacts.size > MAX_VERIFIED) verifiedArtifacts.delete(verifiedArtifacts.keys().next().value as string);
}

// Integrity failures seen per store configuration (or, for a store without one, per store object):
// a remembering that began before one of them (rememberStoredArtifact from upload to remember, a
// live code check of an operation: live-code.ts) is not kept.
const integrityGenerations = new Map<string, number>();
const integrityGenerationsOfObjects = new WeakMap<object, number>();

// Counts an integrity failure of `store`; with a configuration identity, also forgets its artifacts.
function countIntegrityFailure(store: Pick<Store, 'get'>): void {
  const identity = storeIdentity(store as Store);
  if (identity !== null) {
    forgetArtifactsOf(identity);
    return;
  }
  integrityGenerationsOfObjects.set(store, (integrityGenerationsOfObjects.get(store) ?? 0) + 1);
}

// Forgets every verified artifact of the store configuration `identity`, and counts the failure.
function forgetArtifactsOf(identity: string): void {
  integrityGenerations.set(identity, (integrityGenerations.get(identity) ?? 0) + 1);
  for (const key of [...verifiedArtifacts.keys()]) {
    if (key.startsWith(`${identity}\0`)) {
      verifiedArtifacts.delete(key);
    }
  }
}

onStoreIntegrityFailure(countIntegrityFailure);

/** The integrity failures `store` has shown this process so far (pass it to rememberStoredArtifact). */
export function storeIntegrityGeneration(store: Store): number {
  const identity = storeIdentity(store);
  return identity === null
    ? (integrityGenerationsOfObjects.get(store) ?? 0)
    : (integrityGenerations.get(identity) ?? 0);
}

/**
 * Forgets what this process verified or remembered against `store`: its objects were deleted (the
 * owner's storage reset, src/operations/storage-reset.ts), so a content-addressed release prepared
 * before is no longer there, whatever was verified moments ago.
 */
export function forgetStoreArtifacts(store: Store): void {
  countIntegrityFailure(store);
}

/** Tests only: forget every verified artifact of this process. */
export function forgetVerifiedArtifacts(): void {
  verifiedArtifacts.clear();
}

/**
 * Re-validates an already prepared code release from the store, without rebuilding it (promotion,
 * code rollback, migration, contract §6.2): the record exists and hashes to its ID, every listed
 * file exists with its digest, and the record, shell.json and descriptor declare one html_contract.
 * Throws CODE_RELEASE_NOT_PREPARED / CODE_RELEASE_INVALID.
 *
 * Files are checked 16 at a time; a file whose bytes are not parsed here is
 * checked without its bytes when the store's strong MD5 ETag proves them (checkStoredBytes;
 * otherwise read and SHA-256-compared). With `reuse` (the default) a store with a configuration
 * identity reuses a verification of the same release for VERIFIED_TTL_MS; `reuse: false` (every
 * step that makes code live) always checks the store, and its success refreshes the reuse.
 */
export async function verifyCodeArtifact(
  store: Pick<Store, 'get' | 'getIfNoneMatch'>,
  cdId: CodeReleaseId,
  { reuse = true }: { reuse?: boolean } = {},
): Promise<CodeArtifact> {
  const identity = storeIdentity(store as Store);
  if (identity === null) {
    const unshared = phase('code.verify', () => readCodeArtifact(store, cdId));
    unshared.catch(() => countIntegrityFailure(store)); // a failed verification is an integrity failure of the store
    return unshared;
  }
  const key = artifactKey(identity, cdId);
  const known = reuse ? verifiedArtifacts.get(key) : undefined;
  if (known && Date.now() - known.at <= VERIFIED_TTL_MS) {
    count('code.verified-reused');
    return known.artifact;
  }
  const artifact = phase('code.verify', () => readCodeArtifact(store, cdId));
  keepVerified(key, artifact);
  // A failed verification: nothing of this store is trusted from memory.
  artifact.catch(() => forgetArtifactsOf(identity));
  return artifact;
}

/**
 * A release this process has just stored: every file and then the record were written create-only,
 * each one created or found holding exactly these bytes (putImmutable). The artifact is verified
 * from those same bytes, without reading them back, and remembered for `store` like a verification,
 * unless the store showed an integrity failure since `sinceGeneration` (storeIntegrityGeneration()
 * taken before the upload began). Throws CODE_RELEASE_INVALID as verifyCodeArtifact would.
 */
export async function rememberStoredArtifact(
  store: Store,
  cdId: CodeReleaseId,
  files: ReadonlyMap<string, Buffer>,
  recordBytes: Buffer,
  sinceGeneration: number,
): Promise<void> {
  const identity = storeIdentity(store);
  if (identity === null) return;
  const objects = new Map<string, Buffer>([[codeReleaseKey(cdId), recordBytes]]);
  for (const [file, bytes] of files) {
    objects.set(codeFileKey(cdId, file), bytes);
  }
  const stored: Pick<Store, 'get'> = {
    get: async (key) => {
      const body = objects.get(key);
      return body === undefined ? { status: 'missing' } : { status: 'ok', body, token: '"stored"', contentType: null };
    },
  };
  const key = artifactKey(identity, cdId);
  const artifact = readCodeArtifact(stored, cdId);
  await artifact;
  // A failure since the upload began: verify from the store later.
  if (storeIntegrityGeneration(store) !== sinceGeneration) return;
  keepVerified(key, artifact);
}
