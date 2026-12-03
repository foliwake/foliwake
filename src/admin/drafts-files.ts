// The files of setup drafts (drafts.ts): one JSON file per draft, read and replaced atomically
// (temp 0600 + fsync + rename) under a WriteLock per draft.

import { randomBytes } from 'node:crypto';
import { chmod, link, mkdir, open, readFile, readdir, rename, unlink } from 'node:fs/promises';
import path from 'node:path';

import { isObject } from './config-file.js';
import { ApiError } from './errors.js';
import { DRAFT_ID, DRAFT_SCHEMA, type DraftRecord, draftRevision } from './drafts-record.js';
import { WriteLock } from './writes.js';

export class DraftFiles {
  readonly dir: string;
  readonly #locks = new Map<string, WriteLock>();

  constructor(dir: string) {
    this.dir = dir;
  }

  file(id: string): string {
    return path.join(this.dir, `${id}.json`);
  }

  async ensureDir(sub?: string): Promise<string> {
    const dir = sub ? path.join(this.dir, sub) : this.dir;
    const created = await mkdir(dir, { recursive: true, mode: 0o700 });
    if (created !== undefined) await chmod(dir, 0o700); // the umask never widens it; make it exact
    return dir;
  }

  lock(id: string): WriteLock {
    let lock = this.#locks.get(id);
    if (!lock) {
      lock = new WriteLock(this.file(id), { waitMs: 5_000 });
      this.#locks.set(id, lock);
    }
    return lock;
  }

  /** Runs `work` under the draft's lock; an unknown draft is a 404 before any lock file is created. */
  async locked<T>(id: string, work: () => Promise<T>): Promise<T> {
    await this.read(id);
    return this.lock(id).run(work);
  }

  async read(id: string): Promise<DraftRecord> {
    if (!DRAFT_ID.test(id)) throw new ApiError(404, 'DRAFT_UNKNOWN', 'There is no such setup draft.');
    let text: string;
    try {
      text = await readFile(this.file(id), 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT')
        throw new ApiError(
          404,
          'DRAFT_UNKNOWN',
          `There is no setup draft "${id}" (it may have been discarded or completed).`,
        );
      throw error;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      // Never the parser's message: it may quote file content.
      throw new ApiError(
        500,
        'DRAFT_UNREADABLE',
        `The setup draft "${id}" cannot be read (the file is not valid JSON). It was not changed.`,
      );
    }
    if (!isObject(parsed) || parsed.schema !== DRAFT_SCHEMA || parsed.id !== id || !isObject(parsed.site)) {
      throw new ApiError(
        500,
        'DRAFT_UNREADABLE',
        `The setup draft "${id}" is not an ${DRAFT_SCHEMA} record. It was not changed.`,
      );
    }
    const { revision: _stored, ...record } = parsed;
    return {
      checks: {},
      operation: null,
      lastOperation: null,
      finalized: null,
      storage: null,
      name: '',
      stage: 'website',
      ...record,
    } as DraftRecord;
  }

  /** Atomic replace (temp 0600 + fsync + rename); the file must still have `expected` (null: must not exist). */
  async write(record: DraftRecord, expected: string | null): Promise<string> {
    await this.ensureDir();
    const revision = draftRevision(record);
    const file = this.file(record.id);
    const temp = path.join(this.dir, `.${record.id}.json.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
    const handle = await open(temp, 'wx', 0o600);
    let moved = false;
    try {
      try {
        await handle.writeFile(`${JSON.stringify({ ...record, revision }, null, 2)}\n`);
        await handle.sync();
      } finally {
        await handle.close();
      }
      if (expected === null) {
        try {
          await link(temp, file);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'EEXIST')
            throw new ApiError(409, 'DRAFT_CONFLICT', 'A draft with this ID already exists.');
          throw error;
        }
      } else {
        const now = draftRevision(await this.read(record.id));
        if (now !== expected) throw conflict(now);
        await rename(temp, file);
        moved = true;
      }
    } finally {
      if (!moved) await unlink(temp).catch(() => {});
    }
    await syncDirectory(this.dir);
    return revision;
  }

  async ids(): Promise<string[]> {
    let names: string[];
    try {
      names = await readdir(this.dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    return names.flatMap((n) => (/^dr_[0-9a-f]{32}\.json$/.test(n) ? [n.slice(0, -5)] : []));
  }
}

export function conflict(currentRevision: string): ApiError {
  return new ApiError(
    409,
    'DRAFT_CONFLICT',
    'This setup draft changed since this page loaded it (another tab saved it). Nothing was saved. Reload the draft and apply your change again.',
    { currentRevision },
  );
}

export async function syncDirectory(dir: string): Promise<void> {
  let handle;
  try {
    handle = await open(dir, 'r');
    await handle.sync();
  } catch {
    /* not supported here */
  } finally {
    await handle?.close().catch(() => {});
  }
}
