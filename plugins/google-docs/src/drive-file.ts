// The Drive metadata of one listed or read file as a Google Docs session uses it (`FILE_FIELDS`), checked
// from a raw files.get / files.list entry.
import { isRecord } from './json.js';

export const FILE_FIELDS = 'id,name,mimeType,version,trashed,parents,driveId';

export interface DriveFile {
  id: string;
  name: string;
  mimeType: string;
  version: string | null;
  trashed: boolean;
  parents: string[];
  driveId: string | null;
}

/** The DriveFile of a raw Drive entry, or null when it has no ID. */
export function driveFile(value: unknown): DriveFile | null {
  if (!isRecord(value) || typeof value.id !== 'string') return null;
  return {
    id: value.id,
    name: typeof value.name === 'string' ? value.name : '',
    mimeType: typeof value.mimeType === 'string' ? value.mimeType : '',
    version: typeof value.version === 'string' && /^\d{1,30}$/.test(value.version) ? value.version : null,
    trashed: value.trashed === true,
    parents: Array.isArray(value.parents) ? value.parents.filter((p: unknown) => typeof p === 'string') : [],
    driveId: typeof value.driveId === 'string' ? value.driveId : null,
  };
}
