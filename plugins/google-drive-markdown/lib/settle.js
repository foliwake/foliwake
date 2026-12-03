// Reading a Drive file that an author may still be saving (Drive for desktop
// uploads an edited file in steps: the listing and the bytes can disagree for
// a few seconds).
//
// A download is accepted only when its bytes have the checksum Drive lists
// for the file (sha256Checksum when Drive gives one, else md5Checksum); the
// size is never the criterion. When they disagree, the file is read again
// after a pause, up to SETTLE.attempts downloads in all: each retry reads the
// file's metadata (md5Checksum, headRevisionId) before and after the download
// and accepts the bytes only when both readings agree with each other and
// with the bytes, i.e. no save landed in between. A body over the size
// limit although Drive listed it within is a retry too, never an over-limit
// file. The accepted metadata then replaces the listed one (a newer revision is never served under an older
// one). A file that does not settle is reported as unsettled with the last
// bytes read (enough to learn its front-matter id), never as content.
import { createHash } from 'node:crypto';

import { SourceFailure, checkOperation } from '@foliwake/google-docs/http';

/**
 * @typedef {import('foliwake/plugin-api').OperationContext} OperationContext
 * @typedef {{
 *   getFile(op: OperationContext, id: string, fields: string, what?: string): Promise<Record<string, any> | null>,
 *   download(op: OperationContext, id: string, maxBytes: number, what: string): Promise<Uint8Array>,
 * }} DriveAccess
 * @typedef {{ attempts: number, delayMs: number }} SettleTiming
 * @typedef {{ md5: string | null, sha256: string | null, size: number | null, headRevision: string | null, revision: string | null }} Listed
 */

/** Downloads per file before it counts as still being saved, and the pause between them (3–5 s). */
export const SETTLE = Object.freeze({ attempts: 3, delayMs: 4000 });

/** The metadata a retry reads again (files.get). */
export const SETTLE_FIELDS = 'id,md5Checksum,sha256Checksum,headRevisionId,size,trashed';

/** The author-facing text for a file whose listing and bytes still disagree after every attempt. @param {string} file */
export const stillSaving = (file) =>
  `${file} is still being saved to Google Drive; wait a moment, then update the preview again`;

/** What to do about a file that is still being saved. */
export const STILL_SAVING_FIX =
  'Wait until Google Drive has finished saving the file (Drive for desktop shows it as synced), then update the preview again.';

/** @param {Uint8Array} bytes */
export const md5 = (bytes) => createHash('md5').update(bytes).digest('hex');
/** @param {Uint8Array} bytes */
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

/**
 * Whether downloaded bytes are the ones the metadata describes: Drive's sha256Checksum when it lists
 * one (the stronger checksum; an MD5 may collide or be stale), else its md5Checksum. A file with
 * neither never matches (fail closed).
 * @param {Pick<Listed, 'md5' | 'sha256'>} listed
 * @param {Uint8Array} bytes
 */
export const matchesListing = (listed, bytes) =>
  listed.sha256 !== null ? sha256(bytes) === listed.sha256 : listed.md5 !== null && md5(bytes) === listed.md5;

/**
 * Listed fields of a files.list / files.get answer.
 * @param {Record<string, any>} raw
 * @returns {Pick<Listed, 'md5' | 'sha256' | 'size' | 'headRevision'>}
 */
export function listedFields(raw) {
  const md5Checksum =
    typeof raw.md5Checksum === 'string' && /^[0-9a-f]{32}$/.test(raw.md5Checksum) ? raw.md5Checksum : null;
  const sha256Checksum =
    typeof raw.sha256Checksum === 'string' && /^[0-9a-f]{64}$/.test(raw.sha256Checksum) ? raw.sha256Checksum : null;
  const size = typeof raw.size === 'string' && /^\d{1,16}$/.test(raw.size) ? Number(raw.size) : null;
  const headRevision =
    typeof raw.headRevisionId === 'string' && raw.headRevisionId !== '' && raw.headRevisionId.length <= 200
      ? raw.headRevisionId
      : null;
  return { md5: md5Checksum, sha256: sha256Checksum, size, headRevision };
}

/**
 * A pause that ends early when the operation is cancelled; false when the operation's deadline
 * leaves no time for the pause and one more download.
 * @param {OperationContext} op
 * @param {number} ms
 */
async function pause(op, ms) {
  if (Date.now() + 2 * ms > op.deadline) return false;
  await new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      op.signal.removeEventListener('abort', done);
      resolve(undefined);
    }
    op.signal.addEventListener('abort', done, { once: true });
  });
  checkOperation(op);
  return true;
}

/**
 * The bytes of a listed file once its listing and its bytes agree.
 * `settled: true`: `bytes` match `listed`, which is the listing or the newer metadata read by a
 * retry (the caller replaces its entry with it). `settled: false`: they never agreed; `bytes` are the
 * last ones read, for the front-matter id only.
 * @param {DriveAccess} drive
 * @param {OperationContext} op
 * @param {{ id: string } & Listed} entry
 * @param {number} maxBytes
 * @param {string} file names the file in messages
 * @param {SettleTiming} timing
 * @returns {Promise<{ settled: boolean, bytes: Uint8Array, listed: Listed }>}
 */
export async function downloadSettled(drive, op, entry, maxBytes, file, timing) {
  let bytes = await bytesOf(drive, op, entry, maxBytes, file);
  if (bytes !== null && matchesListing(entry, bytes)) return { settled: true, bytes, listed: entry };
  for (let attempt = 2; attempt <= timing.attempts; attempt += 1) {
    if (!(await pause(op, timing.delayMs))) break;
    const before = await metadata(drive, op, entry.id, file);
    const read = await bytesOf(drive, op, { id: entry.id, size: before.size }, maxBytes, file);
    const after = await metadata(drive, op, entry.id, file);
    bytes = read ?? bytes;
    const calm =
      before.md5 === after.md5 && before.sha256 === after.sha256 && before.headRevision === after.headRevision;
    if (read !== null && calm && matchesListing(after, read)) {
      return { settled: true, bytes: read, listed: { ...after, revision: `md5:${after.md5}` } };
    }
  }
  op.logger.warn(
    `google-drive-markdown: ${file}: the Drive listing and the downloaded bytes still differ after ${timing.attempts} attempt(s)`,
  );
  return { settled: false, bytes: bytes ?? new Uint8Array(0), listed: entry };
}

/**
 * One download, bounded by `maxBytes` but not by the size Drive gave (the checksums decide; the bytes
 * of a file still being saved are kept, so its front-matter id can be read). Null when the body is
 * over `maxBytes` although Drive listed it within: the file changed meanwhile (a retry, never a
 * size-limit error).
 * @param {DriveAccess} drive
 * @param {OperationContext} op
 * @param {{ id: string, size: number | null }} listed
 * @param {number} maxBytes
 * @param {string} file
 */
async function bytesOf(drive, op, listed, maxBytes, file) {
  try {
    return await drive.download(op, listed.id, maxBytes, file);
  } catch (error) {
    const grew =
      error instanceof SourceFailure && 'fileTooLarge' in error && listed.size !== null && listed.size <= maxBytes;
    if (grew) return null;
    throw error;
  }
}

/**
 * The current metadata of a file a retry reads again; a file gone meanwhile is SOURCE_CHANGED.
 * @param {DriveAccess} drive
 * @param {OperationContext} op
 * @param {string} id
 * @param {string} file
 */
async function metadata(drive, op, id, file) {
  const raw = await drive.getFile(op, id, SETTLE_FIELDS, file);
  if (raw === null || raw.trashed === true) {
    throw new SourceFailure('SOURCE_CHANGED', `${file} was removed from Google Drive while it was read`, {
      retryable: true,
      fix: 'Update the preview again.',
    });
  }
  return listedFields(raw);
}
