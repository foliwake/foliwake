// Whether an S3 store checks the SHA-256 checksum header of a PUT itself (file-layer §6.2: "where the store can
// verify a SHA-256 itself, it does"; "the capability probe decides"). Decided once per store configuration and
// process: one PUT of a few bytes under `_probe/` whose x-amz-checksum-sha256 names other bytes. A store that checks
// refuses it (400 BadDigest or a checksum-mismatch code): streamed PUTs then carry the header. A store that stores it
// ignores the header (the probe object is deleted again, best effort); a refusal of the header itself
// (InvalidArgument, InvalidRequest, NotImplemented) means it is not sent. Any other answer (throttled, timed out,
// failed, unauthorised) decides nothing: the next write asks again. An invalidation of the store's capabilities
// forgets the decision. Without the header the engine's guard (stream-body.ts) still holds every body to its bytes.
import { createHash, randomBytes } from 'node:crypto';

import { onStoreCapabilitiesInvalidated } from './capability-cache.js';
import { s3ErrorCode } from './s3-errors.js';

/** The answers that prove the store compared the checksum with the bytes it received. */
const CHECKED_CODES = new Set(['BadDigest', 'XAmzContentChecksumMismatch', 'InvalidDigest']);
/** The refusals that prove the store does not take the header. */
const UNSUPPORTED_CODES = new Set(['InvalidArgument', 'InvalidRequest', 'NotImplemented']);

/** A PUT of `body` with `headers` (the probe's own request), and the deletion of its object. */
export interface ChecksumProbeDeps {
  identity: string;
  put(key: string, body: Uint8Array, headers: Record<string, string>): Promise<{ status: number; body: Buffer }>;
  remove(key: string): Promise<unknown>;
}

/** Decisions by configuration: settled, or in flight (shared by concurrent first writes). */
const decided = new Map<string, Promise<boolean>>();

/** The checksum header of `sha256` (hex), as S3 names it. */
export const checksumHeader = (sha256: string): Record<string, string> => ({
  'x-amz-checksum-sha256': Buffer.from(sha256, 'hex').toString('base64'),
});

const sha256Of = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

/** A probe answer that decides nothing (throttled, timed out, a server error, refused credentials...). */
class Inconclusive extends Error {}

// Only these answers decide: the store compared the checksum (true), stored the object (false), or refused the
// header itself (false). Any other answer is asked again by a later write.
function decisionOf(status: number, code: string | null): boolean {
  if (status === 200) return false;
  if (status === 400 && code !== null && CHECKED_CODES.has(code)) return true;
  if ((status === 400 || status === 501) && code !== null && UNSUPPORTED_CODES.has(code)) return false;
  throw new Inconclusive(`checksum probe answered ${status}${code ? ` ${code}` : ''}`);
}

async function probe(deps: ChecksumProbeDeps): Promise<boolean> {
  const key = `_probe/${randomBytes(8).toString('hex')}/checksum`;
  const body = Buffer.from('checksum probe');
  const headers = {
    'If-None-Match': '*',
    'X-Amz-Content-Sha256': sha256Of(body),
    ...checksumHeader(sha256Of(Buffer.from('other bytes'))),
  };
  const answer = await deps.put(key, body, headers);
  if (answer.status === 200) await deps.remove(key).catch(() => {});
  return decisionOf(answer.status, s3ErrorCode(answer.body.toString('utf8')));
}

/**
 * Whether this store configuration checks the checksum header. Decided once (concurrent first writes share one
 * probe); an inconclusive or failed probe decides nothing: this write goes without the header, a later one asks
 * again.
 */
export async function checksumChecked(deps: ChecksumProbeDeps): Promise<boolean> {
  let decision = decided.get(deps.identity);
  if (!decision) {
    decision = probe(deps);
    decided.set(deps.identity, decision);
  }
  try {
    return await decision;
  } catch {
    if (decided.get(deps.identity) === decision) decided.delete(deps.identity);
    return false;
  }
}

// The store is not what was probed (capability-cache.ts invalidation, whatever caused it): decide again.
onStoreCapabilitiesInvalidated((identity) => decided.delete(identity));
