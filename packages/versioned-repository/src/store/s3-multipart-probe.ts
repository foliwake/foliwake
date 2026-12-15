// Whether an S3 store honours `If-None-Match: *` on CompleteMultipartUpload (file-layer §6.2: "a store without it
// falls back to the spool path"; the capability probe decides). Decided once per store configuration and process:
// an object of a few bytes under `_probe/`, then a one-part multipart upload of other bytes to the same key, completed
// conditionally. `exists` with the first bytes still there: honoured. `created`: the store ignored the condition and
// replaced the object, so uploads to it never complete a multipart upload. Any failure decides nothing (the caller
// takes the spool path this time; a later upload asks again). The probe's object is deleted and its upload aborted,
// best effort; an invalidation of the store's capabilities forgets the decision.
import { createHash, randomBytes } from 'node:crypto';

import { onStoreCapabilitiesInvalidated } from './capability-cache.js';
import { streamOfBytes } from './byte-ranges.js';
import type { S3Answer } from './s3-errors.js';
import type { MultipartStore, Store } from './types.js';

/** What the probe needs of its store. */
export interface CompletionProbeDeps {
  identity: string;
  multipart: Omit<MultipartStore, 'multipartCreateOnly'>;
  /** The store itself, for the probe object's create-only write and its read. */
  store(): Pick<Store, 'putCreateOnly' | 'get'>;
  remove(key: string): Promise<unknown>;
}

/** How a capability probe sends one request (the adapter's sendOnce). */
type SendOnce = (
  op: string,
  key: string,
  url: string,
  options: { method: string; headers?: Record<string, string>; body?: Uint8Array; write: boolean },
) => Promise<S3Answer>;

/** The capability probes' own requests (s3-checksum.ts, s3-multipart-probe.ts): a PUT, and the deletion. */
export function probeRequests(sendOnce: SendOnce, objectUrl: (key: string) => string) {
  return {
    put: (key: string, body: Uint8Array, headers: Record<string, string>) =>
      sendOnce('checksumProbe', key, objectUrl(key), { method: 'PUT', headers, body, write: true }),
    remove: (key: string) => sendOnce('deleteObject', key, objectUrl(key), { method: 'DELETE', write: true }),
  };
}

const decided = new Map<string, Promise<boolean>>();

const sha256Of = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

// One conditional completion over an existing object: true when the store refused to replace it.
async function completesOverExisting(deps: CompletionProbeDeps, key: string, uploadId: string): Promise<boolean> {
  const other = Buffer.from('multipart probe: other bytes');
  const options = { bytes: other.byteLength, sha256: sha256Of(other) };
  const part = await deps.multipart.putPart(key, uploadId, 1, streamOfBytes(other), options);
  const done = await deps.multipart.completeMultipartCreateOnly(key, uploadId, [{ partNumber: 1, token: part.token }]);
  return done.status === 'exists';
}

// The conditional completion over the probe's object, in a multipart upload of its own (aborted afterwards).
async function probeUpload(deps: CompletionProbeDeps, key: string, first: Buffer): Promise<boolean> {
  const { uploadId } = await deps.multipart.createMultipart(key);
  try {
    const refused = await completesOverExisting(deps, key, uploadId);
    const kept = await deps.store().get(key);
    return refused && kept.status === 'ok' && kept.body.equals(first);
  } finally {
    await deps.multipart.abortMultipart(key, uploadId).catch(() => {});
  }
}

async function probe(deps: CompletionProbeDeps): Promise<boolean> {
  const key = `_probe/${randomBytes(8).toString('hex')}/multipart`;
  const first = Buffer.from('multipart probe: first bytes');
  if ((await deps.store().putCreateOnly(key, first)).status !== 'created') throw new Error('the probe key exists');
  try {
    return await probeUpload(deps, key, first);
  } finally {
    await deps.remove(key).catch(() => {}); // also when the multipart upload could not even begin
  }
}

/** Whether this store configuration completes multipart uploads create-only; a failed probe answers false. */
export async function conditionalCompletion(deps: CompletionProbeDeps): Promise<boolean> {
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

onStoreCapabilitiesInvalidated((identity) => decided.delete(identity));
