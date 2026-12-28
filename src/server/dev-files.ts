// The files that pages of `foliwake dev` show, each kind by its own provider: data files and image variants of the
// content folder, the code pictures of collections, and pictures and linked files of the media catalog.
import type { IncomingHttpHeaders, Server, ServerResponse } from 'node:http';

import { BRAND } from '@foliwake/release-formats/brand';

import type { DevCollections } from '../collections/dev-inputs.js';
import type { DataSettings } from '../files/kinds.js';
import type { LocalMediaProvider } from '../media/index.js';
import { type DevPictures, type PictureOf, devPictures } from './dev-assets.js';
import { isPictureRequest, serveCollectionPicture } from './dev-collections.js';
import { isDevDataRequest, serveDevData } from './dev-data.js';
import { isDownloadAddress } from './dev-downloads.js';
import { type DevLinkedFiles, type LinkedFileOf, devLinkedFiles } from './dev-linked.js';
import { devMediaProvider, serveMediaVariant } from './dev-media.js';
import { NotFound } from './local-code.js';

export interface DevFilesOptions {
  cwd: string;
  contentRoot: string;
  data: DataSettings | null;
  collections: DevCollections | null;
  log: (text: string) => void;
}

export interface DevFiles extends DevFilesOptions {
  media: LocalMediaProvider;
  pictures: DevPictures;
  linked: DevLinkedFiles;
}

/** One long-lived provider of each kind: decode validation is memoised, variants are cached on disk. */
export const devFiles = (options: DevFilesOptions): DevFiles => ({
  ...options,
  media: devMediaProvider(options.cwd, options.contentRoot, options.data),
  pictures: devPictures(options.cwd),
  linked: devLinkedFiles((text) => options.log(`[${BRAND.command}] ${text}`)),
});

/**
 * Ends what is being fetched as soon as `server` is told to close: its open answers may wait for that. Whoever waits for
 * the close waits until nothing unfinished is left on the disk, so the process may end then.
 */
export function closesWith<T extends Server>(server: T, { linked }: DevFiles): T {
  const close = server.close.bind(server);
  server.close = ((callback) => {
    const stopped = linked.stop();
    return close((error) => void stopped.then(() => callback?.(error)));
  }) as typeof server.close;
  return server;
}

export interface FileRequest {
  /** The path as asked, and its decoded segments. */
  path: string;
  segments: readonly string[];
  query: URLSearchParams;
  method: string | undefined;
  headers: IncomingHttpHeaders;
}

/** What the pages of the present site have of the media catalog. */
export interface CatalogFilesNow {
  pictureOf: PictureOf;
  fileOf: LinkedFileOf;
  /** Whether a page links this data file of the content folder. */
  linksLocal: (source: string) => boolean;
}

const isMissing = (error: unknown): boolean =>
  error instanceof NotFound || (error as NodeJS.ErrnoException | null)?.code === 'ENOENT';

/**
 * A data file of the content folder or of the media catalog. Both have addresses below `/media/`, and a local file may be
 * called what a file of the catalog is: `<sha256>.mp3`. The one rule: a data file that a page of the present site links
 * by its path has its address, with its own checks. The catalog answers when there is none, or when that file cannot be
 * sent, and a data file that no page links comes last.
 */
async function serveStoredFile(
  res: ServerResponse,
  { contentRoot, data, linked }: DevFiles,
  { path, segments: [first, ...rest], method, headers }: FileRequest,
  { fileOf, linksLocal }: CatalogFilesNow,
): Promise<boolean> {
  const isLocal = first === 'media' && isDevDataRequest(data, rest);
  const sendLocal = () => serveDevData(res, { contentRoot, data: data!, rest, method, headers }).then(() => true);
  if (isLocal && linksLocal(rest.join('/'))) {
    const isSent = await sendLocal().catch((error: unknown) => {
      if (res.headersSent || !isMissing(error)) throw error;
      return false;
    });
    if (isSent) return true;
  }
  if (await linked.serve(res, { path, method, headers }, fileOf)) return true;
  if (isDownloadAddress(path)) throw new NotFound();
  return isLocal && sendLocal();
}

/** Answers a request for one of these files; false for any other path. */
export async function serveDevFile(res: ServerResponse, files: DevFiles, request: FileRequest, now: CatalogFilesNow) {
  const { cwd, collections, media, pictures } = files;
  const { path, segments, query, method } = request;
  if (await serveStoredFile(res, files, request, now)) return true;
  const [first, ...rest] = segments;
  if (first === 'media' && segments.length > 1) {
    await serveMediaVariant(res, media, rest, query, method);
    return true;
  }
  if (isPictureRequest(collections, segments)) {
    await serveCollectionPicture(res, cwd, segments, method);
    return true;
  }
  return pictures.serve(res, { path, query, method }, now.pictureOf);
}
