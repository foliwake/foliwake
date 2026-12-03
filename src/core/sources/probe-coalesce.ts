// One probe of the same request at a time: a second identical request while one runs, or within
// 25 s after a good answer, gets the same answer (a double click, two tabs), so a site cannot make
// its upstream be listed over and over. A refusal is not kept: «Check again» after sharing the
// folder must ask the upstream again. Kept in this process only; nothing is written. The key is a
// digest of the whole request, so another candidate or another site is never answered from here.
import { createHash } from 'node:crypto';

import { canonicalJson } from '../../shared/canonical.js';

const REUSE_MS = 25_000;
const MAX_ENTRIES = 100;

interface Entry<T> {
  /** When the answer came; null while the probe runs (never swept then). */
  doneAt: number | null;
  answer: Promise<T>;
}

export function probeCoalescer<T>(reusable: (answer: T) => boolean, now: () => number = Date.now) {
  const entries = new Map<string, Entry<T>>();
  const sweep = (): void => {
    for (const [key, entry] of entries)
      if (entry.doneAt !== null && now() - entry.doneAt > REUSE_MS) entries.delete(key);
    while (entries.size > MAX_ENTRIES) entries.delete(entries.keys().next().value as string);
  };
  return (request: unknown, run: () => Promise<T>): Promise<T> => {
    sweep();
    const key = createHash('sha256').update(canonicalJson(request)).digest('hex');
    const known = entries.get(key);
    if (known) return known.answer;
    const answer = run();
    const entry: Entry<T> = { doneAt: null, answer };
    entries.set(key, entry);
    answer.then(
      (value) => (reusable(value) ? (entry.doneAt = now()) : entries.delete(key)),
      () => entries.delete(key),
    );
    return answer;
  };
}
