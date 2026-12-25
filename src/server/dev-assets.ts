// The pictures of the media catalog in `foliwake dev` (docs/contracts/media-catalog.md §6.2). A page is laid out from
// the size the server tells; the original is fetched when a browser first asks for the picture, checked by its SHA-256
// and kept in the user's cache folder, and the variants are made from it by the same local provider as those of the
// content folder. A picture that cannot be had is a placeholder with its name. Only variants are answered.
import { mkdir, rename, stat, writeFile } from 'node:fs/promises';
import type { ServerResponse } from 'node:http';
import path from 'node:path';

import { stateDir } from '@foliwake/release-formats/brand';

import type { LocalPicture, LocalPictures } from '../catalog/index.js';
import type { AssetVersion } from '../content/page-assets.js';
import type { DataSettings } from '../files/kinds.js';
import { userCacheDir } from '../files/local/cache-dir.js';
import { withTemporary } from '../files/local/folder.js';
import { imageLimitsOf } from '../files/size-limits.js';
import {
  type LocalMediaProvider,
  type MediaDescription,
  createLocalMediaProvider,
  variantWidths,
} from '../media/index.js';
import { sha256Hex } from '../shared/canonical.js';
import { serveMediaVariant } from './dev-media.js';
import { escapeHtml } from './html.js';
import { BASE_HEADERS } from './local-code.js';

const PICTURES = '/_dev/assets/';
const PLACEHOLDER = '/_dev/asset-placeholder.svg';
const SIZE = { width: 960, height: 540 };

export interface DevPictures extends LocalPictures {
  /** Answers a request for one of these pictures; false for any other path. */
  serve(res: ServerResponse, request: PictureRequest): Promise<boolean>;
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
  const srcset = description.srcset.map((variant) => ({ ...variant, url: fromPictures(variant.url) }));
  return { ...description, src: fromPictures(description.src), srcset };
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
function laidOut({ version, size }: LocalPicture): MediaDescription | null {
  if (size === null) return null;
  const url = (width: number) => `${PICTURES}${placeOf(version)}?w=${width}`;
  const srcset = variantWidths(size.width, version.ext).map((width) => ({ width, url: url(width) }));
  return { ok: true, ...size, src: srcset.at(-1)!.url, srcset };
}

export function devPictures(cwd: string, data: DataSettings | null | undefined): DevPictures {
  const folder = path.join(userCacheDir(), 'originals');
  const cacheDir = path.join(stateDir(cwd), 'cache', 'media');
  const limits = imageLimitsOf(data);
  const media: LocalMediaProvider = createLocalMediaProvider({ contentRoot: folder, cacheDir, limits });
  /** The pictures laid out without their bytes, by place. */
  const awaited = new Map<string, LocalPicture>();
  const has = (version: AssetVersion) => isKept(folder, version);

  async function describe(picture: LocalPicture): Promise<MediaDescription> {
    const { version, read, reference } = picture;
    const early = (await has(version)) ? null : laidOut(picture);
    if (early !== null) {
      awaited.set(placeOf(version), picture);
      return early;
    }
    try {
      await keepOriginal(folder, version, read);
    } catch {
      return placeholder(reference);
    }
    return shownFromHere(await media.describe(placeOf(version)));
  }

  /** Fetches what a page was laid out for; the name to show in its place when that fails. */
  async function fetched(place: string): Promise<string | null> {
    const picture = awaited.get(place);
    if (picture === undefined) return null;
    try {
      await keepOriginal(folder, picture.version, picture.read);
      return null;
    } catch {
      return picture.reference;
    }
  }

  async function serve(res: ServerResponse, { path: asked, query, method }: PictureRequest): Promise<boolean> {
    if (asked === PLACEHOLDER) {
      sendPlaceholder(res, query.get('name') ?? '', method);
      return true;
    }
    if (!asked.startsWith(PICTURES)) return false;
    const place = asked.slice(PICTURES.length);
    const missing = await fetched(place);
    if (missing === null) await serveMediaVariant(res, media, place.split('/'), query, method);
    else sendPlaceholder(res, missing, method);
    return true;
  }

  return { has, describe, placeholder, serve };
}
