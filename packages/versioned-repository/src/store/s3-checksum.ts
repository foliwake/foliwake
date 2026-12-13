// Whether an S3 store checks the SHA-256 checksum header of a PUT itself (file-layer §6.2: "where the store can
// verify a SHA-256 itself, it does"; "the capability probe decides"). Decided once per store configuration and
// process: one PUT of a few bytes under `_probe/` whose x-amz-checksum-sha256 names other bytes. A store that checks
// refuses it (400 BadDigest or a checksum-mismatch code): streamed PUTs then carry the header. A store that stores it
// ignores the header (the probe object is deleted again, best effort); any other answer (a store that does not take
// the header) means the header is not sent. A transport failure decides nothing: the next write asks again. Without
// the header the engine's guard (stream-body.ts) still holds every body to its declared bytes.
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

const decided = new Map<string, boolean>();

/** The checksum header of `sha256` (hex), as S3 names it. */
export const checksumHeader = (sha256: string): Record<string, string> => ({
  'x-amz-checksum-sha256': Buffer.from(sha256, 'hex').toString('base64'),
});

const sha256Of = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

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
  return answer.status === 400 && CHECKED_CODES.has(s3ErrorCode(answer.body.toString('utf8')) ?? '');
}

/** Whether this store configuration checks the checksum header (decided once; a failed probe decides nothing). */
export async function checksumChecked(deps: ChecksumProbeDeps): Promise<boolean> {
  const known = decided.get(deps.identity);
  if (known !== undefined) return known;
  try {
    const checks = await probe(deps);
    decided.set(deps.identity, checks);
    return checks;
  } catch {
    return false; // not decided: this write goes without the header, the next one asks again
  }
}
