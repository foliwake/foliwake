// The media catalog of a site whose storage moves (docs/contracts/media-catalog.md §2.4): the steps of the catalog's
// own module (src/catalog/journal/carry.ts) at their places in a run, with their failures as the move's. No other
// step of a move touches a key of a catalog (./protected-keys.ts).
import { type CarryProblem, JournalCarry, JournalCarryError, markFounding } from '../../catalog/index.js';
import { bucketAdmin } from '../../store/bucket-admin.js';
import { openStore } from '../../store/index.js';
import { JOURNAL_DAMAGED, JOURNAL_FULL, JOURNAL_NOT_READY, MoveError, TARGET_USED } from './records.js';
import type { MoveInput } from './run-types.js';

const FAILURES: Record<CarryProblem, { code: MoveError['code']; message: string; retryable: boolean }> = {
  used: {
    code: TARGET_USED,
    message: 'The new storage held a media catalog before. Cancel this move and choose storage that was never used.',
    retryable: false,
  },
  damaged: {
    code: JOURNAL_DAMAGED,
    message: 'The media catalog cannot be read as a whole, here or in the new storage; nothing was switched.',
    retryable: false,
  },
  full: {
    code: JOURNAL_FULL,
    message: 'The media catalog takes no more changes, so its storage cannot move.',
    retryable: false,
  },
  unavailable: {
    code: JOURNAL_NOT_READY,
    message: 'A storage did not give the media catalog in the time a server waits for it. Resume the move.',
    retryable: true,
  },
};

export class CatalogMove {
  readonly #carry: JournalCarry;
  readonly #input: MoveInput;

  constructor(input: MoveInput) {
    const { ports, run } = input;
    this.#input = input;
    this.#carry = new JournalCarry({
      from: openStore(ports.fromConfig),
      to: openStore(ports.toConfig),
      scope: { org: ports.site.org, site: ports.site.id },
      move: { id: run.id, startedAt: run.startedAt },
      by: run.requestedBy,
    });
  }

  /** Once the new storage is this site's by its `site.json`: it holds no key of a catalog but this move's own. */
  requireUnused(): Promise<void> {
    return this.#step(() => this.#carry.requireUnused((prefix) => this.#keysBelow(prefix)));
  }

  /**
   * Copies and proves what the catalog holds now; false when a stop ended it (under the locks none may). The storage
   * counts as one a catalog was founded in from before its mark: it is never reset (src/catalog/founding.ts).
   */
  follow({ mayStop }: { mayStop: boolean }): Promise<boolean> {
    const { store, run, ports } = this.#input;
    const beforeMark = () => markFounding(store.db, run.toTarget);
    const shouldStop = () => mayStop && ports.shouldStop();
    return this.#step(() => this.#carry.follow({ beforeMark, shouldStop }));
  }

  /** Under the locks, before the fence: the epoch the catalog goes on in. */
  open(): Promise<void> {
    return this.#step(() => this.#carry.open());
  }

  /** After the fence: nothing was committed to the current storage since. */
  isCurrent(): Promise<boolean> {
    return this.#step(() => this.#carry.isCurrent());
  }

  async #keysBelow(prefix: string): Promise<string[]> {
    const keys: string[] = [];
    for await (const page of bucketAdmin(this.#input.ports.toConfig).list({ prefix })) {
      keys.push(...page.map(({ key }) => key));
    }
    return keys;
  }

  async #step<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (!(error instanceof JournalCarryError)) throw error;
      const { ports, run } = this.#input;
      ports.log(`storage move ${run.id}: media catalog ${error.problem}: ${error.message}`);
      const { code, message, retryable } = FAILURES[error.problem];
      throw new MoveError(code, message, { retryable });
    }
  }
}
