// The media catalog of a site whose storage moves (docs/contracts/media-catalog.md §2.4): the steps of the catalog's own
// module (src/catalog/journal/reopen.ts) at their places in a run, with their failures as the move's.
import { JournalReopenError, JournalReopening, type ReopenProblem, markFounding } from '../../catalog/index.js';
import { bucketAdmin } from '../../store/bucket-admin.js';
import { openStore } from '../../store/index.js';
import type { DatabaseSync } from 'node:sqlite';
import { addWarning } from './move-runs.js';
import { JOURNAL_DIVERGED, JOURNAL_FULL, JOURNAL_NOT_READY, MoveError, type MoveErrorCode } from './records.js';
import { type MoveInput, phaseReached } from './run-types.js';

const FAILURES: Record<ReopenProblem, { code: MoveErrorCode; message: string; retryable: boolean }> = {
  diverged: {
    code: JOURNAL_DIVERGED,
    message: 'The new storage does not hold the history of the media catalog as it is; nothing was switched.',
    retryable: false,
  },
  full: {
    code: JOURNAL_FULL,
    message: 'The journal of the media catalog takes no more entries, so its storage cannot move.',
    retryable: false,
  },
  changed: {
    code: JOURNAL_NOT_READY,
    message: 'The media catalog changed while it was copied. Resume the move.',
    retryable: true,
  },
  unavailable: {
    code: JOURNAL_NOT_READY,
    message: 'A storage did not answer about the media catalog in time. Resume the move.',
    retryable: true,
  },
};

const LATE_ENTRY = {
  code: 'STORAGE_MOVE_LATE_JOURNAL_ENTRY',
  message:
    'A change of the media catalog that was being saved when the site switched was not carried over. If a change of a ' +
    'picture is missing in Media, make it again.',
};

export class CatalogMove {
  readonly #reopening: JournalReopening;
  readonly #input: MoveInput;

  constructor(input: MoveInput) {
    const { ports, run } = input;
    this.#input = input;
    this.#reopening = new JournalReopening({
      from: openStore(ports.fromConfig),
      to: openStore(ports.toConfig),
      scope: { org: ports.site.org, site: ports.site.id },
      by: run.requestedBy,
    });
  }

  /** Before the first object is copied: storage that founds another journal can never hold this one. */
  begin(): Promise<void> {
    return this.#step(() => this.#reopening.requireSameFounding());
  }

  /** Before a listing of the current storage: what `check` then proves was copied. */
  pin(): Promise<void> {
    return this.#step(() => this.#reopening.pin());
  }

  /** After what was listed was copied and read back: the new storage holds the whole history. */
  check(): Promise<void> {
    return this.#step(() => this.#reopening.check());
  }

  /** Whether the current storage's root is still the one that was checked. */
  isUnmoved(): Promise<boolean> {
    return this.#step(() => this.#reopening.isUnmoved());
  }

  /** Under the locks, as the last thing of a pass. */
  requireUnmoved(): Promise<void> {
    return this.#step(() => this.#reopening.requireUnmoved());
  }

  /**
   * After the fence, before the site's entry names the new storage. From here on that storage counts as one a catalog
   * was founded in: it is never reset (src/catalog/founding.ts).
   */
  activate(db: DatabaseSync): Promise<void> {
    const { run } = this.#input;
    return this.#step(async () => {
      if (!(await this.#reopening.hasJournal())) return;
      markFounding(db, run.toTarget);
      await this.#reopening.activate(() => phaseReached('opened'));
      await phaseReached('activated');
    });
  }

  /** In the sweep: entries that came too late are kept beside the journal, and the owner is told. */
  async keepLate(): Promise<void> {
    const { ports, run, store } = this.#input;
    const late = await this.#step(() => this.#reopening.quarantineLate((prefix) => this.#keysBelow(prefix)));
    if (late.length === 0) return;
    ports.log(`storage move ${run.id}: late entries of the media catalog kept in quarantine: ${late.join(', ')}`);
    addWarning(store.db, run.id, LATE_ENTRY);
  }

  async #keysBelow(prefix: string): Promise<string[]> {
    const keys: string[] = [];
    for await (const page of bucketAdmin(this.#input.ports.fromConfig).list({ prefix })) {
      keys.push(...page.map(({ key }) => key));
    }
    return keys;
  }

  async #step<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (!(error instanceof JournalReopenError)) throw error;
      const { ports, run } = this.#input;
      ports.log(`storage move ${run.id}: media catalog ${error.problem}: ${error.message}`);
      const { code, message, retryable } = FAILURES[error.problem];
      throw new MoveError(code, message, { retryable });
    }
  }
}
