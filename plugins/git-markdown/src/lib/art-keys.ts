// Art keys of one scan (git-markdown with `driveImages`): `art:<key>` → the Drive files of its variants,
// through the art manifests (art-manifest.ts). The engine finds a key's picture in `_art/<variant>/<key>.<ext>`
// of the snapshot, so readPage offers every variant of every key a page uses as media at that path. Resolution
// is by Drive file ID; the manifests are read once per scan, and only when a page uses a key. Before any bytes
// are read, the file must lie inside the Drive art folder (art-scope.ts).
import type { OperationContext } from 'foliwake/plugin-api';
import { ART_FOLDER, artFileOf } from 'foliwake/plugin-helpers';

import { type ArtDrive, failure, imageOfEntry } from './art-entry.js';
import { type ArtTable, mergeArtTables, parseArtManifest } from './art-manifest.js';
import { createArtScope } from './art-scope.js';
import { downloadSettled } from './drive-download.js';
import { type DriveImage, type Read, type Refused, type SettleTiming, problem } from './drive-files.js';
import type { DriveImages } from './drive-images.js';

export type { ArtDrive } from './art-entry.js';

/**
 * One variant of a key; `pinned`: its checksum comes from the manifest, not from Drive; `parents`: the Drive file's
 * parent folders when its metadata was read (null for a pinned entry that needed no request).
 */
export type ArtVariant = {
  variant: string;
  image: DriveImage;
  extension: string;
  file: string;
  pinned: boolean;
  parents: string[] | null;
};

export type KeyResolution = { ok: true; variants: ArtVariant[] } | Refused;

/** The source's own manifest from the commit: its bytes (null: none), or why it cannot be read. */
export type OwnManifest = (op: OperationContext) => Promise<{ bytes: Uint8Array | null } | Refused>;

export type ArtKeysOptions = {
  drive: ArtDrive;
  settle: SettleTiming;
  art: DriveImages;
  library: string;
  ownManifest: OwnManifest;
  manifestName: string;
};

/** The art keys of one scan (createArtKeys). */
export type ArtKeys = ReturnType<typeof createArtKeys>;

type Tables = { ok: true; table: ArtTable; library: DriveImage | null } | Refused;
type Library = { ok: true; table: ArtTable; image: DriveImage | null } | Refused;

const MAX_MANIFEST_BYTES = 8 * 1024 * 1024;
const MANIFEST_FIX = 'Correct the art manifest (format "foliwake-art/1", see the git-markdown README).';
const STALE_PIN = "the Drive file's bytes are not the ones the art manifest pins";
const STALE_PIN_FIX = 'Update the checksum in the art manifest, or remove it to follow Drive.';
const KEY_FIX = 'Add the key to the art manifest (art-library.json in the Drive art folder, or the repository one).';

/** The handle of one variant of a key (opaque to the engine). */
export const artHandle = (variant: string, key: string): string => `art:${variant}:${key}`;

/** The variant and key of an art handle, or null. */
export function parseArtHandle(handle: string): { variant: string; key: string } | null {
  const match = handle.match(/^art:([a-z]{2,3}|default):(.+)$/);
  return match ? { variant: String(match[1]), key: String(match[2]) } : null;
}

/** Whether a folder-relative path is in the reserved folder of art keys. */
export const isArtFolderPath = (relative: string): boolean =>
  relative === ART_FOLDER || relative.startsWith(`${ART_FOLDER}/`);

const manifestProblem = (label: string, message: string): Refused =>
  problem('SOURCE_CONFIG_INVALID', `the art manifest ${label} cannot be used: ${message}`, MANIFEST_FIX);

const decode = (bytes: Uint8Array): string => new TextDecoder('utf-8').decode(bytes);

/** Variants sorted by name, as the engine lists them. */
const byVariant = <T>(variants: Map<string, T>): Array<[string, T]> =>
  [...variants].sort(([a], [b]) => (a < b ? -1 : 1));

/** The manifests of one scan, read once (`tablesOf`), and the resolution of one key through them. */
function createArtTables({ drive, settle, art, library, ownManifest, manifestName }: ArtKeysOptions) {
  let tables: Promise<Tables> | null = null;

  /** The shared library from the art folder (empty when there is none). */
  async function readLibrary(op: OperationContext): Promise<Library> {
    const found = await art.resolve(op, `${art.prefix}/${library}`);
    if (!found.ok && found.problem.code === 'CONTENT_IMAGE_NOT_FOUND') {
      return { ok: true, table: new Map(), image: null };
    }
    if (!found.ok) return found;
    const read = await downloadSettled({ drive, settle }, op, found.image, library, MAX_MANIFEST_BYTES);
    if (!read.ok) return read;
    const parsed = parseArtManifest(decode(read.bytes));
    if (!parsed.ok) return manifestProblem(`${library} (Drive art folder)`, parsed.message);
    return { ok: true, table: parsed.table, image: found.image };
  }

  async function readTables(op: OperationContext): Promise<Tables> {
    const shared = await readLibrary(op);
    if (!shared.ok) return shared;
    const own = await ownManifest(op);
    if ('problem' in own) return own;
    if (own.bytes === null) return { ok: true, table: shared.table, library: shared.image };
    const parsed = parseArtManifest(decode(own.bytes));
    if (!parsed.ok) return manifestProblem(manifestName, parsed.message);
    return { ok: true, table: mergeArtTables(shared.table, parsed.table), library: shared.image };
  }

  function tablesOf(op: OperationContext): Promise<Tables> {
    if (!tables) tables = readTables(op).catch((error: unknown) => failure(error, 'art manifests'));
    return tables;
  }

  async function resolveKey(op: OperationContext, key: string): Promise<KeyResolution> {
    const loaded = await tablesOf(op);
    if (!loaded.ok) return loaded;
    const variants = loaded.table.get(key);
    if (!variants || variants.size === 0) {
      return problem('CONTENT_IMAGE_NOT_FOUND', `art:${key} is not in the art manifests`, KEY_FIX);
    }
    const out: ArtVariant[] = [];
    for (const [variant, entry] of byVariant(variants)) {
      const shown = `art:${key} (${variant})`;
      const found = await imageOfEntry(drive, op, entry, shown).catch((error: unknown) => failure(error, key));
      if (!found.ok) return found;
      out.push({
        variant,
        image: found.image,
        extension: found.extension,
        file: artFileOf(variant, key, found.extension),
        pinned: entry.sha256 !== null || entry.md5 !== null,
        parents: found.parents,
      });
    }
    return { ok: true, variants: out };
  }

  return { tablesOf, resolveKey };
}

/** The art keys of one scan. */
export function createArtKeys(options: ArtKeysOptions) {
  const { drive, settle, art } = options;
  const { tablesOf, resolveKey } = createArtTables(options);
  const keys = new Map<string, Promise<KeyResolution>>();
  const scope = createArtScope({ drive, knownFolder: art.knownFolder });
  // `<variant>:<key>` → scope check
  const located = new Map<string, Promise<Refused | null>>();

  return {
    /** Every key of the manifests (sorted), or why they cannot be read (`foliwake art pull`). */
    async keys(op: OperationContext): Promise<{ ok: true; keys: string[] } | Refused> {
      const loaded = await tablesOf(op);
      return loaded.ok ? { ok: true, keys: [...loaded.table.keys()].sort() } : loaded;
    },

    /** Every variant of `key` (sorted), or why the key cannot be used. Cached per scan. */
    resolve(op: OperationContext, key: string): Promise<KeyResolution> {
      let pending = keys.get(key);
      if (!pending) {
        pending = resolveKey(op, key);
        keys.set(key, pending);
      }
      return pending;
    },

    /** Null when the Drive file of a variant lies inside the art folder, else why it cannot be read. Cached. */
    inside(op: OperationContext, key: string, found: ArtVariant): Promise<Refused | null> {
      const at = `${found.variant}:${key}`;
      let pending = located.get(at);
      if (!pending) {
        const shown = `art:${key} (${found.variant})`;
        const check = scope.check(op, found.image.id, found.parents, shown);
        pending = check.catch((error: unknown) => failure(error, shown));
        located.set(at, pending);
      }
      return pending;
    },

    /** The library file this scan read (null: none), once the manifests are loaded. */
    async library(op: OperationContext): Promise<DriveImage | null> {
      const loaded = await tablesOf(op);
      return loaded.ok ? loaded.library : null;
    },

    /** The bytes of one variant, exactly the ones its manifest entry or Drive listing describes. */
    async read(op: OperationContext, variant: string, key: string, maxBytes: number): Promise<Read> {
      const resolved = await this.resolve(op, key);
      if (!resolved.ok) return resolved;
      const found = resolved.variants.find((v) => v.variant === variant);
      if (!found) return problem('SOURCE_INVALID_OUTPUT', `art:${key} has no variant ${variant}`);
      const outside = await this.inside(op, key, found);
      if (outside) return outside;
      const shown = `art:${key} (${variant})`;
      const read = await downloadSettled({ drive, settle }, op, found.image, shown, maxBytes);
      // Bytes that never match a checksum the manifest pins: the manifest is stale, waiting does not help.
      const stale = !read.ok && found.pinned && read.problem.code === 'SOURCE_CHANGED';
      return stale ? problem('CONTENT_ART_MISMATCH', `${shown}: ${STALE_PIN}`, STALE_PIN_FIX) : read;
    },
  };
}
