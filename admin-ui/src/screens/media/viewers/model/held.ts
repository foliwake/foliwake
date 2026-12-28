// What an open model has taken and must give back. Everything is put here the moment it is taken, so one release is right
// for every way out: a model that was closed, one that stopped half-way while it was opened, and one that broke later.
import { logProblem } from './problem';

export class Held {
  #releases: (() => void)[] = [];

  add(release: () => void): void {
    this.#releases.push(release);
  }

  /** The last taken is given back first. One that cannot be does not keep the others; a second call does nothing. */
  release(): void {
    for (const release of this.#releases.splice(0).reverse()) {
      try {
        release();
      } catch (error) {
        logProblem('A part of a model was not given back.', error);
      }
    }
  }
}
