// One document's Markdown compiled as one page, the way preview compiles it (soft block checks, the code's
// templates and reference tables, the source's path mappings), but alone: no other page is read, so the
// site-wide checks (other pages' paths, link targets) are not made here. The page's images are not read
// either: each is described by the size the source gave (or a default) and served by URL from the view's
// image route. The page file and empty stand-ins for its images live in a private temporary folder for the
// compilation only (the content checks look at files on disk); it is removed afterwards.
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { unaskedAssets } from '../../catalog/index.js';
import { type PageResult, processPage } from '../../content/page.js';
import type { MediaDescription, MediaProvider } from '../../media/index.js';
import type { SourceConfig } from '../../sources/config.js';
import { pageMapperOf, syncedDocuments } from '../../sources/mappings.js';
import type { LocationMap } from '../../sources/plugin-api.js';
import type { ViewCode } from './live-code.js';

/** The size an image without one from the source is described with (CSS scales it down to the column). */
const DEFAULT_SIZE = { width: 1200, height: 800 };

/** A view reads one document of a source, not the catalog of the site. */
const NOT_LOOKED_UP = {
  message: 'Pictures of the media catalog are not shown in this view.',
  fix: 'Preview the page to see them.',
};

export interface ViewImage {
  /** The media name the Markdown uses, relative to the document. */
  name: string;
  handle: string;
  size: { width: number; height: number } | null;
}

export interface CompileRequest {
  source: SourceConfig;
  /** The document's source-relative path (`lesson/ru.md`). */
  document: string;
  markdown: string;
  pageId: string;
  locations: LocationMap;
  images: readonly ViewImage[];
  code: ViewCode;
  /** The URL an image is served at. */
  imageUrl: (handle: string) => string;
}

/** The content-root-relative path of a media name used by `document`. */
const besideDocument = (document: string, name: string): string => path.posix.join(path.posix.dirname(document), name);

/** Describes the view's images by their handles: no bytes are read. */
function viewMedia(request: CompileRequest): MediaProvider {
  const byPath = new Map(request.images.map((image) => [besideDocument(request.document, image.name), image]));
  return {
    async describe(relativePath: string): Promise<MediaDescription> {
      const image = byPath.get(relativePath);
      if (!image) return { ok: false, code: 'CONTENT_IMAGE_NOT_FOUND', message: 'The image is not part of this document.' };
      const { width, height } = image.size ?? DEFAULT_SIZE;
      const url = request.imageUrl(image.handle);
      return { ok: true, width, height, src: url, srcset: [{ width, url }] };
    },
  };
}

/** Writes the page file and an empty stand-in for each image under `root`. */
async function layOut(root: string, request: CompileRequest): Promise<string> {
  const file = path.join(root, ...request.document.split('/'));
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, request.markdown);
  for (const image of request.images) {
    const stand = path.join(root, ...besideDocument(request.document, image.name).split('/'));
    await mkdir(path.dirname(stand), { recursive: true });
    await writeFile(stand, '');
  }
  return file;
}

/** The compiled page (its body null when it has errors that stop rendering). */
export async function compileViewPage(request: CompileRequest): Promise<PageResult> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'foliwake-view-'));
  try {
    const file = await layOut(root, request);
    const { source, document, pageId, locations, code } = request;
    const synced = syncedDocuments([{ document, pageId, locations }]);
    const mapper = pageMapperOf([{ prefix: '', source: source.id, rules: source.mappings ?? [], ...synced }]);
    const problem = `The page uses site blocks, but code release ${code.id} defines none; promote code that defines them first.`;
    const { result } = await processPage({
      cwd: root,
      contentRoot: root,
      absoluteFile: file,
      sourceRead: { text: request.markdown },
      media: viewMedia(request),
      siteBlocks: code.pack ? { pack: code.pack, soft: true } : { pack: null, problem, soft: true },
      templates: code.artifact.templates,
      authoringDefault: code.artifact.authoring,
      readers: code.artifact.readers,
      references: code.references,
      mapping: mapper?.(document) ?? null,
      assets: unaskedAssets(NOT_LOOKED_UP),
    });
    return result;
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
