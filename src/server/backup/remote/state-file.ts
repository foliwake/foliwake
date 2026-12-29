// The record on the server's side (record.ts): one small file in a folder that the caller names, for whoever shows the
// state of the backups without a key of the bucket.
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';

import { publishFile } from '../../../shared/publish-file.js';
import { DataBackupError } from '../data-files.js';
import { giveToOwnerOf } from '../owner.js';
import { type CopyRecord, MAX_RECORD_BYTES, emptyRecord, recordOf, recordText } from './record.js';

export const STATE_FILE = 'backup-state.json';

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

  /** Null when there is none, or none of this instance that can be read. */
  read(): CopyRecord | null {
    return readStateFile(this.#file, this.instance);
  }

  change(change: (known: CopyRecord) => CopyRecord): CopyRecord {
    const next = change(this.read() ?? emptyRecord(this.instance));
    try {
      publishFile(this.#file, recordText(next), { prepare: (temp) => giveToOwnerOf(this.folder, temp) });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? 'unknown reason';
      throw new DataBackupError(`The state could not be written to ${this.#file} (${code}).`);
    }
    return next;
  }
}

function textOf(file: string): string | null {
  try {
    return statSync(file).size > MAX_RECORD_BYTES ? null : readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new DataBackupError(`${file} cannot be read.`);
  }
}

/** `instance`: null takes the record of whichever instance it is. */
export function readStateFile(file: string, instance: string | null): CopyRecord | null {
  const text = textOf(file);
  if (text === null) return null;
  return recordOf(text, instance ?? instanceIn(text));
}

function instanceIn(text: string): string {
  try {
    return String((JSON.parse(text) as { instance?: unknown } | null)?.instance);
  } catch {
    return '';
  }
}
