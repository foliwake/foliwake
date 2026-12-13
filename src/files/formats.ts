// How a data kind declares its formats: the media type and the delivery come from the shared table
// (@foliwake/release-formats/data-files), which origins read, so the registry and the origins cannot disagree.
import { type DataFileDelivery, DATA_FILE_FORMATS } from '@foliwake/release-formats/data-files';

import type { FileFormat } from './kinds.js';

/** A data format as a kind declares it: everything but the media type, which the shared table holds. */
export type DataFormatSpec = Omit<FileFormat, 'contentType'>;

function sharedFormatOf(ext: string) {
  const shared = DATA_FILE_FORMATS[ext];
  if (shared === undefined) throw new Error(`data format ${ext} has no row in DATA_FILE_FORMATS`);
  return shared;
}

/** A data format with its media type from the shared table. */
export function dataFormat(spec: DataFormatSpec): FileFormat {
  return Object.freeze({ ...spec, contentType: sharedFormatOf(spec.ext).type });
}

/** The delivery of a data kind: that of its formats in the shared table (registry-rules.ts checks they agree). */
export function deliveryOf(ext: string): DataFileDelivery {
  return sharedFormatOf(ext).delivery;
}
