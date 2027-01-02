// The pictures of the media catalog in `foliwake dev` (docs/contracts/media-catalog.md §6.2). A page is laid out from
// the size the server tells; the original is fetched when a browser first asks for the picture, checked by its SHA-256
// and kept in the user's cache folder, and the variants are made from it by the same local provider as those of the
// content folder. A draft (§6.3) is read from its own file each time and kept nowhere but as variants. A picture that
// cannot be had is a placeholder with its name. Only variants are answered, and only of
// pictures that the present site shows (dev-site.ts).
import { mkdir, rename, stat, writeFile } from 'node:fs/promises';
import type { ServerResponse } from 'node:http';
import path from 'node:path';

import { stateDir } from '@foliwake/release-formats/brand';

import type { LocalPicture, LocalPictures } from '../catalog/index.js';
import type { AssetVersion } from '../content/page-assets.js';
import { userCacheDir } from '../files/local/cache-dir.js';
import { withTemporary } from '../files/local/folder.js';
import { ORIGINAL_MAX_BYTES } from '../files/upload/originals.js';
import {
  type ImageVariant,
  type LocalMediaProvider,
  type MediaDescription,
  createLocalMediaProvider,
  describedImage,
  isPictureExtension,
  variantWidths,
} from '../media/index.js';
import { sha256Hex } from '../shared/canonical.js';
import { serveMediaVariant, serveVariantOfBytes } from './dev-media.js';
import { escapeHtml } from './html.js';
import { BASE_HEADERS, NotFound } from './local-code.js';

const PICTURES = '/_dev/assets/';
const PLACEHOLDER = '/_dev/asset-placeholder.svg';
const SIZE = { width: 960, height: 540 };

/** Drafts have addresses of their own, with their names: two of the same bytes are two files. */
const DRAFT_PICTURES = '/_dev/drafts/';

/** The picture an address names: a version of the catalog by its original, or a draft by its name and bytes. */
export type PictureName = Pick<AssetVersion, 'sha256' | 'ext'> & Pick<LocalPicture, 'draft'>;

/** The picture of this name when the present site shows it; else null. */
export type PictureOf = (name: PictureName) => Promise<LocalPicture | null>;

export interface DevPictures extends LocalPictures {
  /** Answers a request for a picture that `pictureOf` has now; false for any other path. */
  serve(res: ServerResponse, request: PictureRequest, pictureOf: PictureOf): Promise<boolean>;
}

export interface PictureRequest {
  path: string;
  query: URLSearchParams;
  method: string | undefined;
}

/** Where an original is below the folder of originals: named by its hash, with the extension its format needs. */
const placeOf = ({ sha256, ext }: AssetVersion): string => `${sha256.slice(0, 2)}/${sha256}.${ext}`;

const fromPictures = (url: string): string => url.replace(/^\/media\//, PICTURES);

function shownFromHere(description: MediaDescription): MediaDescription {
  if (!description.ok) return description;
  const here = (files: ImageVariant[]) => files.map((file) => ({ ...file, url: fromPictures(file.url) }));
  const { src, srcset, stored } = description;
  const files = { src: fromPictures(src), srcset: here(srcset), ...(stored ? { stored: here(stored) } : {}) };
  return { ...description, ...files };
}

async function isKept(folder: string, version: AssetVersion): Promise<boolean> {
  const kept = await stat(path.join(folder, placeOf(version))).catch(() => null);
  return kept?.size === version.bytes;
}

async function keepOriginal(folder: string, version: AssetVersion, read: () => Promise<Buffer>): Promise<void> {
  if (await isKept(folder, version)) return;
  const file = path.join(folder, placeOf(version));
  const bytes = await read();
  if (sha256Hex(bytes) !== version.sha256) throw new Error('the server sent other bytes than the picture has');
  await mkdir(path.dirname(file), { recursive: true });
  await withTemporary(file, async (temporary) => {
    await writeFile(temporary, bytes, { mode: 0o600 });
    await rename(temporary, file);
  });
}

function placeholderSvg(name: string): string {
  const { width, height } = SIZE;
  const text = `<text x="50%" y="50%" text-anchor="middle" font-family="sans-serif" font-size="28">${escapeHtml(name)}</text>`;
  const frame = '<rect width="100%" height="100%" fill="#e8e8e8" stroke="#9a9a9a" stroke-dasharray="12 8"/>';
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">${frame}${text}</svg>`;
}

function placeholder(reference: string): MediaDescription {
  const src = `${PLACEHOLDER}?name=${encodeURIComponent(reference)}`;
  return { ok: true, ...SIZE, src, srcset: [{ width: SIZE.width, url: src }] };
}

function sendPlaceholder(res: ServerResponse, name: string, method: string | undefined): void {
  const svg = Buffer.from(placeholderSvg(name), 'utf8');
  // Opened on its own it runs nothing, whatever the name holds.
  const headers = { 'Content-Type': 'image/svg+xml', 'Content-Security-Policy': "default-src 'none'" };
  res.writeHead(200, { ...BASE_HEADERS, ...headers, 'Content-Length': svg.length });
  res.end(method === 'HEAD' ? undefined : svg);
}

/** The picture a page shows before its bytes are here: the variants its size will give. */
function laidOut({ version, size, draft }: LocalPicture): MediaDescription | null {
  if (size === null) return null;
  const base = draft === null ? PICTURES : `${DRAFT_PICTURES}${draft}/`;
  const file = draft === null ? placeOf(version) : `${version.sha256}.${version.ext}`;
  const url = (width: number) => `${base}${file}?w=${width}`;
  const files = variantWidths(size.width, version.ext).map((width) => ({ width, url: url(width) }));
  return describedImage({ ...size, format: version.ext }, files);
}

const CATALOG_ADDRESS = new RegExp(`^${PICTURES}([0-9a-f]{2})/((?:\\1)[0-9a-f]{62})\\.([a-z0-9]{1,16})$`);
const DRAFT_ADDRESS = new RegExp(`^${DRAFT_PICTURES}(.+)/([0-9a-f]{64})\\.([a-z0-9]{1,16})$`);

/** The picture an address names, as laidOut writes it; null for any other address. */
function askedFor(address: string): PictureName | null {
  const version = CATALOG_ADDRESS.exec(address);
  if (version !== null) return { draft: null, sha256: version[2]!, ext: version[3]! };
  const draft = DRAFT_ADDRESS.exec(address);
  return draft === null ? null : { draft: draft[1]!, sha256: draft[2]!, ext: draft[3]! };
}

export function devPictures(cwd: string): DevPictures {
  const folder = path.join(userCacheDir(), 'originals');
  const cacheDir = path.join(stateDir(cwd), 'cache', 'media');
  // Whether a picture is within the site's limit is said by the answer that lets it be shown.
  const limits = { maxBytes: ORIGINAL_MAX_BYTES };
  const media: LocalMediaProvider = createLocalMediaProvider({
    contentRoot: folder,
    cacheDir,
    limits,
    isOfMedia: true,
  });
  /** The originals being fetched, by place: each once, however many ask for it. */
  const fetching = new Map<string, Promise<void>>();

  function hold({ version, read }: LocalPicture): Promise<void> {
    const place = placeOf(version);
    const running = fetching.get(place);
    if (running !== undefined) return running;
    const started = keepOriginal(folder, version, read).finally(() => fetching.delete(place));
    fetching.set(place, started);
    return started;
  }

  async function describe(picture: LocalPicture): Promise<MediaDescription> {
    const isHere = picture.draft === null && (await isKept(folder, picture.version));
    const early = isHere ? null : laidOut(picture);
    if (early !== null) return early;
    try {
      await hold(picture);
    } catch {
      return placeholder(picture.reference);
    }
    return shownFromHere(await media.describe(placeOf(picture.version)));
  }

  /** The variant of a draft; none when its file has other bytes by now: the page that names it is older. */
  async function sendDraft(res: ServerResponse, { version, read }: LocalPicture, { query, method }: PictureRequest) {
    const ext = `.${version.ext}`;
    const bytes = await read().catch(() => null);
    if (bytes === null || !isPictureExtension(ext)) throw new NotFound();
    await serveVariantOfBytes(res, media, { bytes, ext }, query, method);
  }

  async function sendPicture(res: ServerResponse, picture: LocalPicture, request: PictureRequest) {
    if (picture.draft !== null) return sendDraft(res, picture, request);
    const { query, method } = request;
    try {
      await hold(picture);
    } catch {
      return sendPlaceholder(res, picture.reference, method);
    }
    await serveMediaVariant(res, media, placeOf(picture.version).split('/'), query, method);
  }

  async function serve(res: ServerResponse, request: PictureRequest, pictureOf: PictureOf): Promise<boolean> {
    if (request.path === PLACEHOLDER) {
      sendPlaceholder(res, request.query.get('name') ?? '', request.method);
      return true;
    }
    if (![PICTURES, DRAFT_PICTURES].some((prefix) => request.path.startsWith(prefix))) return false;
    const asked = askedFor(request.path);
    // The folder of originals is shared by every project of the user: what is there is no permission to show it.
    const picture = asked === null ? null : await pictureOf(asked);
    if (picture === null) throw new NotFound();
    await sendPicture(res, picture, request);
    return true;
  }

  return { describe, placeholder, serve };
}
