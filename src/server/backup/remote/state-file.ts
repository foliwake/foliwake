// The record on the server's side (record.ts): one small file in a folder that the caller names, for whoever shows the
// state of the backups without a key of the bucket.
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';

import { FileLockBusy, withFileLock } from '../../../shared/file-lock.js';
import { publishFile } from '../../../shared/publish-file.js';
import { DataBackupError } from '../data-files.js';
import { giveToOwnerOf } from '../owner.js';
import {
  type CopyRecord,
  MAX_RECORD_BYTES,
  UnreadableRecord,
  emptyRecord,
  merged,
  recordOf,
  recordText,
} from './record.js';

export const STATE_FILE = 'backup-state.json';
const LOCK = '.backup-state.lock';

export class StateFile {
  readonly #file: string;

  constructor(
    private readonly folder: string,
    private readonly instance: string,
  ) {
    this.#file = path.join(folder, STATE_FILE);
    if (!statSync(folder, { throwIfNoEntry: false })?.isDirectory()) {
      throw new DataBackupError(`--state ${folder} is not a folder.`);
    }
  }

  /** Adds what is new to what the file knows at that moment, one run at a time; what was written. */
  async merge(news: Partial<CopyRecord>, now: Date): Promise<CopyRecord> {
    const lock = path.join(this.folder, LOCK);
    const work = async (): Promise<CopyRecord> => {
      giveToOwnerOf(this.folder, lock);
      const known = readStateFile(this.#file, this.instance) ?? emptyRecord(this.instance);
      const next = merged(known, news, now);
      publishFile(this.#file, recordText(next), { prepare: (temp) => giveToOwnerOf(this.folder, temp) });
      return next;
    };
    try {
      return await withFileLock(lock, work);
    } catch (error) {
      if (error instanceof DataBackupError) throw error;
      const code = (error as NodeJS.ErrnoException).code ?? 'unknown reason';
      const why = error instanceof FileLockBusy ? 'another run holds its lock' : code;
      throw new DataBackupError(`The state could not be written to ${this.#file} (${why}).`);
    }
  }
}

function textOf(file: string): string | null {
  try {
    if (statSync(file).size > MAX_RECORD_BYTES) throw new UnreadableRecord(file);
    return readFileSync(file, 'utf8');
  } catch (error) {
    if (error instanceof UnreadableRecord) throw error;
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new DataBackupError(`${file} cannot be read.`);
  }
}

/** Null when there is none. `instance`: null takes the record of whichever instance it is. */
export function readStateFile(file: string, instance: string | null): CopyRecord | null {
  const text = textOf(file);
  return text === null ? null : recordOf(text, instance, file);
}
