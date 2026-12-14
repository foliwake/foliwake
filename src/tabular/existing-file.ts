// P8 for people: when a schema is not accepted and --out already holds an indexed file, the refusal also names the
// columns the new schema adds and removes against that file's meta (names only).
import { openIndexedFile } from '@foliwake/indexed-file';
import { type Dataset, TabularError } from '@foliwake/tabular-core';

import { fileRangeSource } from './file-source.js';

async function columnsOf(file: string): Promise<string[] | null> {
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

/** The refusal, with the added and removed column names against an existing output file when there is one. */
export async function compareWithExisting(error: unknown, out: string, dataset: Dataset): Promise<unknown> {
  if (!(error instanceof TabularError) || error.code !== 'SCHEMA_NOT_ACCEPTED') return error;
  const before = await columnsOf(out);
  if (before === null) return error;
  const now = dataset.columns.map((c) => c.name);
  const added = now.filter((name) => !before.includes(name));
  const removed = before.filter((name) => !now.includes(name));
  const list = (names: string[]) => (names.length === 0 ? 'none' : names.join(', '));
  const against = `Against ${out}: columns added ${list(added)}; removed ${list(removed)}.`;
  return new TabularError(error.code, `${error.message}\n${against}`);
}
