// Whether an S3 store checks the SHA-256 checksum header of a PUT itself (file-layer §6.2: "where the store can
// verify a SHA-256 itself, it does"; "the capability probe decides"). Decided once per store configuration and
// process: one PUT of a few bytes under `_probe/` whose x-amz-checksum-sha256 names other bytes. A store that checks
// refuses it (400 BadDigest or a checksum-mismatch code): streamed PUTs then carry the header. A store that stores it
// ignores the header (the probe object is deleted again, best effort); another refusal (a store that does not take
// the header) means the header is not sent. A throttled, failed or unauthorised probe decides nothing: the next
// write asks again. Without the header the engine's guard (stream-body.ts) still holds every body to its bytes.
import { createHash, randomBytes } from 'node:crypto';

import { s3ErrorCode } from './s3-errors.js';

/** The answers that prove the store compared the checksum with the bytes it received. */
const CHECKED_CODES = new Set(['BadDigest', 'XAmzContentChecksumMismatch', 'InvalidDigest']);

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

/** A probe answer that decides nothing (throttled, a server error, refused credentials): asked again later. */
class Inconclusive extends Error {}

const isTransient = (status: number) => status === 429 || status >= 500 || status === 401 || status === 403;

async function probe(deps: ChecksumProbeDeps): Promise<boolean> {
  const key = `_probe/${randomBytes(8).toString('hex')}/checksum`;
  const body = Buffer.from('checksum probe');
  const headers = {
    'If-None-Match': '*',
    'X-Amz-Content-Sha256': sha256Of(body),
    ...checksumHeader(sha256Of(Buffer.from('other bytes'))),
  };
  const answer = await deps.put(key, body, headers);
  if (isTransient(answer.status)) throw new Inconclusive(`checksum probe answered ${answer.status}`);
  if (answer.status === 200) await deps.remove(key).catch(() => {});
  return answer.status === 400 && CHECKED_CODES.has(s3ErrorCode(answer.body.toString('utf8')) ?? '');
}

/**
 * Whether this store configuration checks the checksum header. Decided once (concurrent first writes share one
 * probe); an inconclusive or failed probe decides nothing: this write goes without the header, a later one asks
 * again. forgetChecksumDecision drops a decision when the store's capabilities are invalidated.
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

/** Forgets the decision of a configuration (the store is not what was probed: s3.ts invalidation). */
export function forgetChecksumDecision(identity: string): void {
  decided.delete(identity);
}
