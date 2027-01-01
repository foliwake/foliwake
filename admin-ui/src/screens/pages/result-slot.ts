// Pages shows one result at a time: the newest of the results it could show replaces the older ones
// (a finished preview update, a publication, a change to live made here — an Undo or a page taken off live —,
// a selection kept over a new preview). A preview update
// still running is newer than every result before it: its progress is card 1 of the strip, so the slot
// stays empty until it ends. Pure: tested in test/admin-ui/result-slot.test.js.

/** The results the slot can hold; `running` is a preview update in progress (it shows nothing here). */
export type ResultKey = 'publish' | 'take' | 'change' | 'carried' | 'running';

/** When each candidate happened (ISO time); null or absent: not a candidate now. */
export type ResultTimes = Partial<Record<ResultKey, string | null>>;

/** Ties: a running update over a finished one; a finished update over the selection kept over it. */
const ORDER: readonly ResultKey[] = ['running', 'take', 'change', 'publish', 'carried'];

/** The newest candidate, or null when there is none. Equal times keep the earlier key of `ORDER`. */
export function newestResult(times: ResultTimes): ResultKey | null {
  let newest: ResultKey | null = null;
  let newestAt = '';
  for (const key of ORDER) {
    const at = times[key];
    if (!at || (newest !== null && at <= newestAt)) continue;
    newest = key;
    newestAt = at;
  }
  return newest;
}
