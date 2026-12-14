// The one line a command prints for a refusal of the tabular layer or of the format: its code and message.
// Both kinds of message are written to hold names and numbers only, never row values (policy P7).
import { IndexedFileError } from '@foliwake/indexed-file';
import { TabularError } from '@foliwake/tabular-core';

export function describeIndexError(error: unknown): string | null {
  if (error instanceof TabularError || error instanceof IndexedFileError) return `${error.code}: ${error.message}`;
  if (error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'EEXIST')) {
    return `${String(error.code)}: ${error.message}`;
  }
  return null;
}
