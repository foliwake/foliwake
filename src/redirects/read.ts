import { REDIRECT_LIMITS } from '@foliwake/release-formats/redirect-object';
import type { RedirectSource } from '@foliwake/release-formats/site-config';
import { TabularError } from '@foliwake/tabular-core';
import type { CollectionReading } from '../collections/reading.js';
import { CollectionProblem, type PinnedSnapshots } from '../collections/table-source.js';
import { REDIRECT_COLUMNS, type RedirectInput, redirectRows, unreadable } from './rows.js';

function failure(error: unknown) {
  if (error instanceof Error && error.name === 'AbortError') throw error;
  if (error instanceof TabularError || error instanceof CollectionProblem) return error.message;
  return 'Check the source and credentials, then sync again.';
}

/** A failed read never stands for an empty table. Only a complete set can replace the reviewed rules. */
export async function readRedirects(
  sources: readonly RedirectSource[],
  reading: CollectionReading,
  pinned: PinnedSnapshots | null,
): Promise<RedirectInput> {
  const input: RedirectInput = { rows: [], errors: [] };
  const tables = reading.tables(pinned);
  for (const from of sources) {
    try {
      const table = await tables.raw(from, REDIRECT_COLUMNS);
      const parsed = redirectRows(from, table);
      const total = input.rows.length + input.errors.length + parsed.rows.length + parsed.errors.length;
      if (total > REDIRECT_LIMITS.rows) {
        const limit = unreadable(from, 'Reduce the tables to 100,000 rows in total across all languages.');
        return { rows: [], errors: [limit, ...input.errors, ...parsed.errors] };
      }
      for (const error of parsed.errors) input.errors.push(error);
      for (const rule of parsed.rows) input.rows.push(rule);
    } catch (error) {
      input.errors.push(unreadable(from, failure(error)));
    }
  }
  if (!input.rows.length) return input;
  try {
    const leaks = await reading.secrets();
    // A URL escape must not hide a credential from the same check used on plain cells.
    const unsafe = (address: string) => leaks(address) || leaks(decodeURIComponent(address));
    for (const { source, destination, at } of input.rows) {
      const column = unsafe(source) ? 'Source' : destination && unsafe(destination) ? 'Destination' : null;
      if (column) {
        const fix = 'Remove the credential from the address.';
        input.errors.push({ code: 'REDIRECT_CREDENTIAL', at, column, fix });
      }
    }
  } catch (error) {
    input.errors.push(unreadable(sources[0]!, failure(error)));
  }
  if (input.errors.length) input.rows = [];
  return input;
}
