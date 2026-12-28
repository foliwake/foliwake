// The file of a version as viewers get it: here, and in no viewer, an address is made and the session is used.
import type { AdminApi } from '../../../api/client';
import { type FileToRead, originalAddress, readVersion, thumbnail, whyUnplayed } from '../../../api/media-files';
import { failureOf } from '../use-answer';
import type { FileSource } from './viewer';

export function fileSource(api: AdminApi, of: FileToRead): FileSource {
  return {
    address: originalAddress(of),
    thumbnail: (profile, signal) => thumbnail(api, of, profile, signal),
    read: (most, signal) => readVersion(api, of, most, signal),
    whyUnplayed: (signal) =>
      whyUnplayed(api, of, signal).then(
        () => null,
        (error: unknown) => failureOf(error).message,
      ),
  };
}
