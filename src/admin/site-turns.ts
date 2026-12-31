// Work that takes a process of its own, in turn: one at a time for a site, and a few for the whole server, however
// many requests ask for it. What came first starts first, unless its own site is still at work.

interface Turn {
  site: string;
  start: () => void;
}

export class SiteTurns {
  readonly #atWork = new Set<string>();
  #waiting: Turn[] = [];

  constructor(private readonly atOnce: number) {}

  /** Does `work` when it is its turn, and answers as it does. */
  async run<T>(site: string, work: () => Promise<T>): Promise<T> {
    await new Promise<void>((start) => {
      this.#waiting.push({ site, start });
      this.#startNext();
    });
    try {
      return await work();
    } finally {
      this.#atWork.delete(site);
      this.#startNext();
    }
  }

  #startNext(): void {
    const next = this.#waiting.find(({ site }) => !this.#atWork.has(site));
    if (next === undefined || this.#atWork.size >= this.atOnce) return;
    this.#waiting = this.#waiting.filter((turn) => turn !== next);
    this.#atWork.add(next.site);
    next.start();
    this.#startNext();
  }
}
