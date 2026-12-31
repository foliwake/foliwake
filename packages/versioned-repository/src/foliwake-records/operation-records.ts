// The immutable release records that one operation has read, shared by its readers (W2), moved from records.ts.
import { codeReleaseId, contentReleaseId, trustRecord } from './records.js';

/** Immutable release records (never refs, transition markers or provenance). */
const SHAREABLE = /^(?:preview\/)?(site-releases|content-releases|code-releases)\/([A-Za-z0-9_]+)\.json$/;

/**
 * The exact bytes of immutable release records one operation has read, shared
 * by its readers (source opening's store read, the publisher). Scope: one
 * operation; create it per operation and drop it afterwards — it is never a
 * cross-operation or persistent "verified" ledger. Accepted only for record
 * keys (refs and markers are mutable and always read fresh), only as
 * well-formed JSON, and a content release only when its bytes hash to its
 * content-addressed name; anything else is refused and its reader reads the
 * store as before. Missing records are never remembered. Bounded by
 * `maxBytes`.
 */
export interface OperationRecords {
  get(key: string): Buffer | undefined;
  offer(key: string, bytes: Buffer): void;
  readonly size: number;
}

/** What one operation keeps at most: the releases it compares, five of the largest that can be published. */
const SHARED_RECORD_BYTES = 64 * 1024 * 1024;

export function createOperationRecords(options: { maxBytes?: number } = {}): OperationRecords {
  const { maxBytes = SHARED_RECORD_BYTES } = options;
  const bytesByKey = new Map<string, Buffer>();
  let total = 0;
  return {
    get: (key) => bytesByKey.get(key),
    offer(key, bytes) {
      if (bytesByKey.has(key) || total + bytes.byteLength > maxBytes) return;
      const match = SHAREABLE.exec(key);
      if (!match) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(bytes.toString('utf8'));
      } catch {
        return;
      }
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return;
      if (match[1] === 'content-releases' && contentReleaseId(trustRecord('content-release', parsed)) !== match[2])
        return;
      if (match[1] === 'code-releases' && codeReleaseId(trustRecord('code-release', parsed)) !== match[2]) return;
      total += bytes.byteLength;
      bytesByKey.set(key, Buffer.from(bytes)); // a private copy: later changes to the caller's buffer cannot reach it
    },
    get size() {
      return bytesByKey.size;
    },
  };
}
