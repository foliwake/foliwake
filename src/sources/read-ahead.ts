// Bounded read-ahead of plugin reads (capabilities.concurrentReads).
//
// The coordinator commits items strictly in order (checks, file writes, diagnostics), so the
// snapshot and its report never depend on timing. This module only STARTS the plugin operations of
// the next items early: readPage of every item of a batch, then readMedia of every reference a
// ready page names (the first page naming a handle only; a later page uses the bytes the
// coordinator already has, as without read-ahead). At most `limit` operations run at once; with
// `limit` 1 nothing is started early and every read happens when the item is committed.
//
// A started operation is awaited by the commit that needs it, which sees its result or error in
// order. When a commit fails, `run` stops starting new operations and waits for the started ones
// before it returns: no operation of the job starts after the job ended (its folders are removed
// then).
import type { ItemDescriptor, MediaReference } from './plugin-api.js';

type Ready<P> = { kind: 'ready'; media: MediaReference[] } & P;

export interface ReadAheadSource<P, M> {
  readPage(item: ItemDescriptor): Promise<P | Ready<P>>;
  readMedia(nativeId: string, ref: MediaReference): Promise<M>;
  /** False when the bytes of `ref` will not be read from the plugin (kept from the base). */
  wantsMedia(nativeId: string, document: string, ref: MediaReference): Promise<boolean>;
}

export class ReadAhead<P extends { kind: string }, M> {
  readonly #limit: number;
  readonly #source: ReadAheadSource<P, M>;
  readonly #pages = new Map<string, Promise<P>>();
  readonly #media = new Map<string, Promise<M>>();
  readonly #handles = new Set<string>();
  /** Reads a commit asked for (started ahead or not): never started (again) ahead. */
  readonly #taken = new Set<string>();

  constructor(limit: number, source: ReadAheadSource<P, M>) {
    this.#limit = Math.max(1, Math.floor(limit));
    this.#source = source;
  }

  /** The page result of `item`: the read started ahead, else a read now. */
  page(item: ItemDescriptor): Promise<P> {
    const started = this.#pages.get(item.nativeId);
    this.#pages.delete(item.nativeId);
    this.#taken.add(`page\0${item.nativeId}`);
    return started ?? this.#source.readPage(item);
  }

  /** The media result of `ref` for `nativeId`: the read started ahead, else a read now. */
  media(nativeId: string, ref: MediaReference): Promise<M> {
    const key = `${nativeId}\0${ref.handle}`;
    const started = this.#media.get(key);
    this.#media.delete(key);
    this.#taken.add(key);
    return started ?? this.#source.readMedia(nativeId, ref);
  }

  /** Commits `items` in order with `commit`, reading ahead meanwhile. */
  async run(items: readonly ItemDescriptor[], commit: (item: ItemDescriptor) => Promise<void>): Promise<void> {
    if (this.#limit === 1 || items.length < 2) {
      for (const item of items) await commit(item);
      return;
    }
    let stopped = false;
    const queue: Array<() => Promise<void>> = [];
    const settle = <T>(work: Promise<T>): Promise<T> => {
      work.catch(() => {}); // awaited (and reported) by the commit that needs it
      return work;
    };
    const pageTask = (item: ItemDescriptor) => async (): Promise<void> => {
      if (this.#taken.has(`page\0${item.nativeId}`)) return;
      const work = settle(this.#source.readPage(item));
      this.#pages.set(item.nativeId, work);
      const page = await work.catch(() => null);
      if (page === null || page.kind !== 'ready') return;
      const document = (page as unknown as { document: string }).document;
      const media: Array<() => Promise<void>> = [];
      for (const ref of (page as Ready<P>).media) {
        if (this.#handles.has(ref.handle)) continue;
        this.#handles.add(ref.handle);
        media.push(async () => {
          const key = `${item.nativeId}\0${ref.handle}`;
          if (stopped || this.#taken.has(key) || !(await this.#source.wantsMedia(item.nativeId, document, ref)) || this.#taken.has(key)) return;
          const work = settle(this.#source.readMedia(item.nativeId, ref));
          this.#media.set(key, work);
          await work.catch(() => {});
        });
      }
      queue.unshift(...media); // media of earlier pages first: the next commit needs them
    };
    queue.push(...items.map(pageTask));
    const worker = async (): Promise<void> => {
      for (;;) {
        const task = stopped ? undefined : queue.shift();
        if (!task) return;
        await task();
      }
    };
    const workers = Array.from({ length: this.#limit - 1 }, worker);
    try {
      for (const item of items) await commit(item);
    } finally {
      stopped = true;
      await Promise.allSettled(workers);
      // Reads started ahead that no commit took (the job failed): settled above, then dropped.
      await Promise.allSettled([...this.#pages.values(), ...this.#media.values()]);
      this.#pages.clear();
      this.#media.clear();
    }
  }
}
