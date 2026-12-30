// What a run writes down, on the server and in the bucket. A record that cannot be written is no reason to lose the
// copy that it is about: the run goes on, and what went wrong is told at its end.
import { DataBackupError } from '../data-files.js';
import type { Clock } from '../attempts.js';
import type { BackupBucket } from './backup-bucket.js';
import type { CopyRecord } from './record.js';
import type { StateFile } from './state-file.js';

export class Journal {
  readonly #problems = new Set<string>();

  constructor(
    private readonly bucket: BackupBucket,
    private readonly state: StateFile | null,
    private readonly clock: Clock,
  ) {}

  /** What went wrong until now, in words; empty: nothing. */
  get problems(): string {
    return [...this.#problems].join(' ');
  }

  /** The record of the server; null when there is none, or it could not be written. */
  async onServer(news: Partial<CopyRecord>): Promise<CopyRecord | null> {
    const { state } = this;
    return state && this.#trying(() => state.merge(news, this.clock.now()));
  }

  /** In both places; the record of the bucket, null when it could not be written. */
  async everywhere(news: Partial<CopyRecord>): Promise<CopyRecord | null> {
    // Each can know more than the other: the server of a copy that the bucket's record missed, the bucket of another
    // run, or from before the file on the server was lost.
    const onServer = await this.onServer(news);
    const missed = onServer && (await this.#trying(() => this.bucket.existing(onServer)));
    const known = await this.#trying(() => this.bucket.mergeRecord({ ...news, ...missed }, this.clock.now()));
    if (known) await this.onServer(known);
    return known;
  }

  async #trying<T>(work: () => Promise<T>): Promise<T | null> {
    try {
      return await work();
    } catch (error) {
      if (!(error instanceof DataBackupError)) throw error;
      this.#problems.add(error.message);
      return null;
    }
  }
}
