// Whether a service keeps to the condition of a write (`If-None-Match`, `If-Match`), also at the end of an upload in
// parts. One that ignores it answers as if all were well, and then two runs write over each other: so each condition is
// tried where it must be refused, over objects that a check made for this.
import type { S3Store } from '../../../store/s3.js';
import { type Patience, patiently } from './patience.js';
import { declaredOf, streamOf } from './upload.js';

const OTHER = Buffer.from('foliwake data backup-check: this must not be written\n');
/** The form of an ETag, of no object. */
const NO_VERSION = `"${'0'.repeat(32)}"`;
const TYPE = 'text/plain';

async function joinsOver(store: S3Store, key: string, patience: Patience): Promise<boolean> {
  const { uploadId } = await patiently(patience, () => store.createMultipart(key));
  try {
    const send = () => store.putPart(key, uploadId, 1, streamOf(OTHER, patience.signal), declaredOf(OTHER));
    const { token } = await patiently(patience, send);
    const parts = [{ partNumber: 1, token }];
    const { status } = await patiently(patience, () => store.completeMultipartCreateOnly(key, uploadId, parts));
    return status !== 'exists';
  } finally {
    await store.abortMultipart(key, uploadId).catch(() => {});
  }
}

/** `small` and `inParts` are there. What was written over them against its condition, in words. */
export async function writesTakenOver(
  store: S3Store,
  small: string,
  inParts: string,
  patience: Patience,
): Promise<string[]> {
  const options = { withMd5: true };
  const created = await patiently(patience, () => store.putCreateOnly(small, OTHER, TYPE, options));
  const replaced = await patiently(patience, () => store.putIfMatch(small, OTHER, NO_VERSION, TYPE, options));
  const isJoined = await joinsOver(store, inParts, patience);
  return [
    ...(created.status === 'exists' ? [] : ['a new object over one that is there (If-None-Match)']),
    ...(replaced.status === 'precondition_failed' ? [] : ['a change of a version that is not there (If-Match)']),
    ...(isJoined ? ['an upload in parts over an object that is there (If-None-Match)'] : []),
  ];
}
