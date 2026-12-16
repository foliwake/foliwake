// P8 for people: when a schema is not accepted and --out already holds an indexed file, the refusal also names the
// columns the new schema adds and removes against that file's meta (names only).
import { openIndexedFile } from '@foliwake/indexed-file';
import { type Dataset, TabularError } from '@foliwake/tabular-core';

import { fileRangeSource } from './file-source.js';

/** The columns the named file of the dataset exports (its list, or every column that is not markdown). */
function fileColumns(dataset: Dataset, name: string): string[] {
  const listed = dataset.files.find((f) => f.name === name)?.columns ?? null;
  return dataset.columns
    .filter((c) => c.type !== 'markdown' && (listed === null || listed.includes(c.name)))
    .map((c) => c.name);
}

/** The columns of the rows in an indexed file, or null when it has none or is no such file. */
export async function columnsOf(file: string): Promise<string[] | null> {
  let opened: Awaited<ReturnType<typeof fileRangeSource>> | null = null;
  try {
    opened = await fileRangeSource(file);
    const indexed = await openIndexedFile(opened.source);
    return (indexed.meta.columns ?? []).map((c) => c.name);
  } catch {
    return null;
  } finally {
    await opened?.close();
  }
}

/**
 * The refusal, with the added and removed column names of this file against the existing output file. That file is
 * only a baseline: it shows what was built last, not which schema was accepted before.
 */
export async function compareWithExisting(error: unknown, out: string, dataset: Dataset, file: string) {
  if (!(error instanceof TabularError) || error.code !== 'SCHEMA_NOT_ACCEPTED') return error;
  const before = await columnsOf(out);
  if (before === null) return error;
  const now = fileColumns(dataset, file);
  const added = now.filter((name) => !before.includes(name));
  const removed = before.filter((name) => !now.includes(name));
  const list = (names: string[]) => (names.length === 0 ? 'none' : names.join(', '));
  const against = `Against the file now at ${out}: columns added ${list(added)}; removed ${list(removed)}.`;
  return new TabularError(error.code, `${error.message}\n${against}`);
}
