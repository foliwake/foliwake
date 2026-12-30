// The bucket of the copies: what an instance does with it. It writes new objects, reads and lists. It has no way to
// delete one, and only the record (record.ts) and the marker of a check are ever written a second time.
import { bucketAdmin } from '../../../store/bucket-admin.js';
import { type S3Store, createS3Store } from '../../../store/s3.js';
import type { GetResult } from '../../../store/types.js';
import { DataBackupError } from '../data-files.js';
import type { Encrypted } from './age.js';
import { TakerFailed, isForbidden, telling } from './bucket-failure.js';
import { writesTakenOver } from './conditions.js';
import { type CopyKind, isCopyName } from './names.js';
import { type ReadRequest, type ReadResult, readObject } from './object-reader.js';
import { type Patience, patiently } from './patience.js';
import {
  type Copy,
  type CopyRecord,
  RECORD_NAME,
  STATES,
  UnreadableRecord,
  emptyRecord,
  merged,
  recordOf,
  recordText,
} from './record.js';
import type { BackupSettings } from './settings.js';
import { type Uploaded, uploadEncrypted } from './upload.js';

/** Joining many parts can take a service a while; a part that goes out keeps its request alive by itself. */
const REQUEST_MS = 120_000;
const WRITES = 5;
/** A bucket that locks each new object takes no write without a checksum header. */
const LOCKABLE = { withMd5: true };

/** What is under a name now, and what a write in its place must name. */
type Present = Extract<GetResult, { status: 'ok' }> | null;

export class BackupBucket {
  readonly #store: S3Store;

  constructor(
    private readonly settings: BackupSettings,
    private readonly patience: Patience,
  ) {
    this.#store = createS3Store({ ...settings.bucket, timeoutMs: REQUEST_MS });
  }

  get instance(): string {
    return this.settings.instance;
  }

  /** The names below `<instance>/<folder>` and their sizes, in order: for copies, the oldest first. */
  async list(folder: string): Promise<{ key: string; size: number }[]> {
    return telling('The bucket could not be listed', () => this.#listed(`${this.instance}/${folder}`));
  }

  #listed(prefix: string): Promise<{ key: string; size: number }[]> {
    return patiently(this.patience, async () => {
      const listed: { key: string; size: number }[] = [];
      for await (const page of bucketAdmin(this.settings.bucket).list({ prefix, strict: true })) listed.push(...page);
      return listed;
    });
  }

  /** The copies of this instance in the bucket, the oldest first. */
  async copies(): Promise<{ key: string; size: number }[]> {
    const listed = [...(await this.list('daily/')), ...(await this.list('monthly/'))];
    const timeOf = (key: string): string => key.slice(key.lastIndexOf('/') + 1);
    return listed
      .filter(({ key }) => isCopyName(this.instance, key))
      .sort((a, b) => (timeOf(a.key) < timeOf(b.key) ? -1 : 1));
  }

  upload(kind: CopyKind, source: Encrypted, plainBytes: number, warn: (line: string) => void): Promise<Uploaded> {
    const { instance, patience } = this;
    return telling('The copy could not be uploaded', () =>
      uploadEncrypted({ store: this.#store, instance, kind, source, plainBytes, patience, warn }),
    );
  }

  /** Reads an object whole. A failure of `take` comes back as it was. */
  async read(object: string, take?: ReadRequest['take']): Promise<ReadResult> {
    const { patience } = this;
    try {
      return await telling(`${object} could not be read from the bucket`, () =>
        readObject({ store: this.#store, object, patience, take }),
      );
    } catch (error) {
      throw error instanceof TakerFailed ? error.reason : error;
    }
  }

  /** Reads an upload again; anything but the very file that was sent is an error. */
  async readBack({ object, bytes, sha256 }: Uploaded): Promise<void> {
    const got = await this.read(object);
    if (got.bytes === bytes && got.sha256 === sha256) return;
    throw new DataBackupError(
      `${object} was uploaded, but the bucket gives back another file (${got.bytes} bytes, ${bytes} were sent). ` +
        'It is no good copy. The last good one is still the one before it.',
    );
  }

  /** The size of an object; null when it is not there. */
  sizeOf(object: string): Promise<number | null> {
    return telling(`${object} could not be looked up`, async () => {
      const head = await patiently(this.patience, () => this.#store.head(object));
      return head.status === 'ok' ? head.size : null;
    });
  }

  /**
   * An object read whole, small ones only. A key that may list one folder alone is told 403 for a name that is not
   * there, on S3 itself: then the list says whether it is there.
   */
  async #present(name: string): Promise<Present> {
    const key = `${this.instance}/${name}`;
    try {
      const got = await patiently(this.patience, () => this.#store.get(key));
      return got.status === 'ok' ? got : null;
    } catch (error) {
      if (!isForbidden(error)) throw error;
      const listed = await this.list(name);
      const isThere = listed.some((item) => item.key === key);
      if (isThere) throw new UnreadableRecord(`${key} in the bucket`, 'this key may not read it');
      return null;
    }
  }

  /** Writes a small object that may be there already, never over a version that was not looked at. */
  async replace(name: string, next: (present: Present) => string): Promise<void> {
    const key = `${this.instance}/${name}`;
    await telling(`${key} could not be written`, async () => {
      for (let tried = 0; tried < WRITES; tried++) {
        const present = await this.#present(name);
        const body = Buffer.from(next(present));
        const written = present
          ? await this.#store.putIfMatch(key, body, present.token, 'application/json', LOCKABLE)
          : await this.#store.putCreateOnly(key, body, 'application/json', LOCKABLE);
        if (written.status === 'ok' || written.status === 'created') return;
      }
      throw new DataBackupError(`${key} is being written by others all the time. Is one name used for two instances?`);
    });
  }

  /** Whether an object with this whole name is in the bucket; null: the key may neither read nor list there. */
  async holds(key: string): Promise<boolean | null> {
    return telling(`It is not known whether the bucket has ${key}`, async () => {
      try {
        return (await patiently(this.patience, () => this.#store.get(key))).status === 'ok';
      } catch (error) {
        if (!isForbidden(error)) throw error;
      }
      try {
        return (await this.#listed(key)).some((item) => item.key === key);
      } catch (error) {
        if (isForbidden(error)) return null;
        throw error;
      }
    });
  }

  /** What the service took of three writes that it must refuse, over two objects of a check. Empty: it refused all. */
  takenOver(small: string, inParts: string): Promise<string[]> {
    const key = `${this.instance}/${small}`;
    return telling('The conditions of a write could not be tried', () =>
      writesTakenOver(this.#store, key, inParts, this.patience),
    );
  }

  /** The record; null when there is none. One that cannot be read is an error (UnreadableRecord). */
  async record(): Promise<CopyRecord | null> {
    const present = await telling(`${this.#recordKey} could not be read`, () => this.#present(RECORD_NAME));
    return present && this.#parsed(present);
  }

  /** The record for work that can do without it: one that cannot be read is told, and is none. */
  async recordOrTold(warn: (line: string) => void): Promise<CopyRecord | null> {
    try {
      return await this.record();
    } catch (error) {
      if (!(error instanceof UnreadableRecord)) throw error;
      warn(error.message);
      return null;
    }
  }

  get #recordKey(): string {
    return `${this.instance}/${RECORD_NAME}`;
  }

  #parsed({ body }: NonNullable<Present>): CopyRecord {
    return recordOf(body.toString('utf8'), this.instance, `${this.#recordKey} in the bucket`);
  }

  /** Of `known`, the copies that this bucket has: a file on the server can name some of a bucket used before. */
  existing(known: CopyRecord): Promise<Partial<CopyRecord>> {
    return telling('The copies that the server knows could not be looked up', async () => {
      const found: Partial<CopyRecord> = {};
      for (const state of STATES) {
        const copy = known[state];
        if (copy !== null && (await this.#has(copy))) found[state] = copy;
      }
      return found;
    });
  }

  async #has({ object, bytes }: Copy): Promise<boolean> {
    return (await this.#listed(object)).some((item) => item.key === object && item.size === bytes);
  }

  /** Adds what is new to what the record says at that moment; what was written. */
  async mergeRecord(news: Partial<CopyRecord>, now: Date): Promise<CopyRecord> {
    let written = emptyRecord(this.instance);
    await this.replace(RECORD_NAME, (present) => {
      written = merged(present ? this.#parsed(present) : emptyRecord(this.instance), news, now);
      return recordText(written);
    });
    return written;
  }
}
