// The spool path of uploads (file-layer §6.2): parts of a `whole` format, and every part on a store without
// multipart writes, are kept on this server's scratch disk, one file per part and content
// (`<scratch>/<session>/<n>.<sha256>.part`), until the complete file can be hashed and checked; only then is it
// written to the store, streamed, create-only. A part file is named by its own SHA-256, so an attempt the session
// record did not keep never replaces the bytes of the one it kept.
//
// The scratch folder is a cache of this server process, not state: the session record in the store says which parts
// were received. A request that reaches another server process (or one whose scratch folder was lost) finds the
// parts missing, and the session goes back to the first missing part (spooledPrefix), so the client sends them
// again. Nothing else depends on the folder.
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readdir, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import type { FileSite } from './context.js';
import type { ReceivedPart, UploadSessionRecord } from './sessions.js';

const READ_PIECE_BYTES = 1024 * 1024;

const UPLOAD_ID = /^up_[0-9a-f]{32}$/;

// A session's folder; only for an id this engine makes (sessions.ts checks every record it reads).
function sessionDir(site: FileSite, id: string): string {
  if (!UPLOAD_ID.test(id)) throw new Error(`not an upload session id: ${JSON.stringify(id)}`);
  return path.join(site.scratchDir, id);
}
const partPath = (site: FileSite, id: string, part: Pick<ReceivedPart, 'n' | 'sha256'>): string =>
  path.join(sessionDir(site, id), `${part.n}.${part.sha256}.part`);

/** A part that did not arrive as declared: its size or its SHA-256. */
export class PartMismatch extends Error {}

// Counts and hashes what passes on.
function hashing(seen: { bytes: number; hash: ReturnType<typeof createHash> }) {
  return async function* (source: AsyncIterable<Buffer>) {
    for await (const chunk of source) {
      seen.bytes += chunk.byteLength;
      seen.hash.update(chunk);
      yield chunk;
    }
  };
}

/**
 * Writes part `n` to the scratch folder: to a temporary file, kept only when it has the declared size and SHA-256
 * (then renamed into place, replacing an earlier copy of the part).
 */
export async function spoolPart(
  site: FileSite,
  id: string,
  part: { n: number; bytes: number; sha256: string },
  body: Readable,
): Promise<void> {
  await mkdir(sessionDir(site, id), { recursive: true, mode: 0o700 });
  const temporary = `${partPath(site, id, part)}.${randomBytes(6).toString('hex')}.tmp`;
  const seen = { bytes: 0, hash: createHash('sha256') };
  try {
    await pipeline(body, hashing(seen), createWriteStream(temporary, { mode: 0o600 }));
    if (seen.bytes !== part.bytes) throw new PartMismatch(`part ${part.n} has ${seen.bytes} of ${part.bytes} bytes`);
    if (seen.hash.digest('hex') !== part.sha256) throw new PartMismatch(`part ${part.n} has another SHA-256`);
    await rename(temporary, partPath(site, id, part));
  } finally {
    await rm(temporary, { force: true });
  }
}

async function sizeOf(file: string): Promise<number | null> {
  try {
    return (await stat(file)).size;
  } catch {
    return null;
  }
}

/** The received parts this server still holds, from the first: the session continues after the last of them. */
export async function spooledPrefix(site: FileSite, session: UploadSessionRecord): Promise<ReceivedPart[]> {
  const held: ReceivedPart[] = [];
  for (const part of session.parts) {
    if ((await sizeOf(partPath(site, session.id, part))) !== part.bytes) break;
    held.push(part);
  }
  return held;
}

/** The spooled parts in order, as one stream read in pieces. */
export function spooledStream(site: FileSite, session: UploadSessionRecord): ReadableStream<Uint8Array> {
  const files = session.parts.map((part) => partPath(site, session.id, part));
  async function* pieces() {
    for (const file of files) yield* createReadStream(file, { highWaterMark: READ_PIECE_BYTES });
  }
  return Readable.toWeb(Readable.from(pieces())) as ReadableStream<Uint8Array>;
}

/** A part file of an attempt still being written is left alone for this long. */
const ATTEMPT_GRACE_MS = 10 * 60 * 1000;
const PART_FILE = /^([1-9][0-9]*)\.([0-9a-f]{64})\.part$/;

// Whether a file of the session's folder is still needed: a part the record names, or an attempt in progress.
async function isNeeded(file: string, name: string, session: UploadSessionRecord, now: number): Promise<boolean> {
  const part = PART_FILE.exec(name);
  if (part) return session.parts.some((each) => each.n === Number(part[1]) && each.sha256 === part[2]);
  const modified = (await stat(file).catch(() => null))?.mtimeMs ?? 0;
  return name.endsWith('.tmp') && now - modified < ATTEMPT_GRACE_MS;
}

/**
 * Removes what the session record does not name: parts of attempts that lost (another request's attempt was kept),
 * parts a rollback forgot, and temporary files of attempts that died. Answers the bytes the folder still holds.
 */
export async function pruneSpool(site: FileSite, session: UploadSessionRecord, now: number): Promise<number> {
  const dir = sessionDir(site, session.id);
  const names = await readdir(dir).catch(() => [] as string[]);
  let kept = 0;
  for (const name of names) {
    const file = path.join(dir, name);
    if (await isNeeded(file, name, session, now)) kept += (await sizeOf(file)) ?? 0;
    else await rm(file, { force: true });
  }
  return kept;
}

/**
 * Whether the session's folder may take one more part: at most the file and two parts (one attempt in progress
 * besides the parts the record names), after what the record does not name was removed.
 */
export async function hasRoomFor(site: FileSite, session: UploadSessionRecord, now: number): Promise<boolean> {
  return (await pruneSpool(site, session, now)) + session.partBytes <= session.bytes + 2 * session.partBytes;
}

/** Removes a session's spooled parts; never throws. */
export async function removeSpool(site: FileSite, id: string): Promise<void> {
  await rm(sessionDir(site, id), { recursive: true, force: true }).catch(() => {});
}
