// The one line a command prints for a refusal of the tabular layer, the format or the site configuration: its
// code and message. These messages hold names, paths and numbers only, never row values (policy P7).
import { IndexedFileError } from '@foliwake/indexed-file';
import { TabularError } from '@foliwake/tabular-core';

import { ConfigError } from '../sites/config-types.js';

const FILE_CODES = new Set(['ENOENT', 'EEXIST', 'EACCES', 'EISDIR', 'ENOTDIR', 'OUTPUT_NOT_REPLACED']);

export function describeIndexError(error: unknown): string | null {
  if (error instanceof TabularError || error instanceof IndexedFileError) return `${error.code}: ${error.message}`;
  if (error instanceof ConfigError) return `CONFIG_INVALID: ${error.message}`;
  if (!(error instanceof Error) || !('code' in error) || typeof error.code !== 'string') return null;
  if (FILE_CODES.has(error.code) || /^CONFIG_[A-Z_]+$/.test(error.code)) return `${error.code}: ${error.message}`;
  return null;
}
