// Art manifests of a git-markdown source with `driveImages`: which Drive file each art key names, per
// country. Two optional manifests in one format (`foliwake-art/1`, below): the shared library in the Drive
// art folder and the source's own one in the commit; for each key and variant the source's entry wins.
import { ART_KEY, ART_VARIANT } from 'foliwake/plugin-helpers';

/*
 * Layout (keys carry no country, other countries reuse the pictures):
 * - the shared LIBRARY, `driveImages.library` (default `art-library.json`), a file at the root of the Drive art
 *   folder. Every source that points at the same art folder shares it, whichever repository or country it has;
 * - the source's own manifest, `driveImages.manifest` (default `art-manifest.json`, relative to the source
 *   folder, in the commit): additions and overrides of this repository, reviewed with its text.
 *
 *   { "schema": "foliwake-art/1",
 *     "art": { "watering/can-near-bed": {
 *                "default": { "drive": "<fileId>", "sha256": "…", "md5": "…", "size": 123, "type": "png" },
 *                "am":      { "drive": "<fileId>" } } } }
 *
 * A key may be written with its `art:` prefix. `default` is the picture every country uses; a country code
 * (`ge`, `am`) overrides it for pages of that country. `sha256`/`md5` pin the bytes (the Drive file must have
 * them); without them the Drive file is followed as it is. `type` saves a Drive request when the bytes are
 * pinned. A manifest without `art` (an older path list) adds no key.
 */

export const ART_SCHEMA = 'foliwake-art/1';
export const DEFAULT_LIBRARY = 'art-library.json';
export const DEFAULT_MANIFEST = 'art-manifest.json';
const DRIVE_ID = /^[A-Za-z0-9_-]{10,200}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const MD5 = /^[0-9a-f]{32}$/;
const TYPES = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif']);
const MAX_KEYS = 50_000;

/** One variant of a key. */
export type ArtEntry = {
  drive: string;
  sha256: string | null;
  md5: string | null;
  size: number | null;
  type: string | null;
};

/** key → variant → entry */
export type ArtTable = Map<string, Map<string, ArtEntry>>;

export type Parsed = { ok: true; table: ArtTable } | { ok: false; message: string };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const optional = (value: unknown, form: RegExp): string | null =>
  typeof value === 'string' && form.test(value) ? value : null;

/** One entry, or why it is not one. */
function entryOf(value: unknown): ArtEntry | string {
  if (!isRecord(value)) return 'an entry must be an object with "drive"';
  if (typeof value.drive !== 'string' || !DRIVE_ID.test(value.drive)) return '"drive" must be a Drive file ID';
  if (value.sha256 !== undefined && optional(value.sha256, SHA256) === null) return '"sha256" must be 64 hex digits';
  if (value.md5 !== undefined && optional(value.md5, MD5) === null) return '"md5" must be 32 hex digits';
  const size = Number.isSafeInteger(value.size) && Number(value.size) >= 0 ? Number(value.size) : null;
  if (value.size !== undefined && size === null) return '"size" must be a byte count';
  const type = typeof value.type === 'string' ? value.type.toLowerCase() : null;
  if (value.type !== undefined && (type === null || !TYPES.has(type)))
    return `"type" must be one of ${[...TYPES].join(', ')}`;
  return { drive: value.drive, sha256: optional(value.sha256, SHA256), md5: optional(value.md5, MD5), size, type };
}

/** The variants of one key, or why they are not. */
function variantsOf(value: unknown): Map<string, ArtEntry> | string {
  if (!isRecord(value)) return 'a key must map variants ("default", a country code) to entries';
  const variants = new Map<string, ArtEntry>();
  for (const [variant, raw] of Object.entries(value)) {
    if (variant !== 'default' && !ART_VARIANT.test(variant)) return `"${variant}" is not "default" or a country code`;
    const entry = entryOf(raw);
    if (typeof entry === 'string') return `${variant}: ${entry}`;
    variants.set(variant, entry);
  }
  return variants;
}

/** A manifest's text as a table, or why it is not a manifest. */
export function parseArtManifest(text: string): Parsed {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ok: false, message: 'it is not valid JSON' };
  }
  if (!isRecord(raw)) return { ok: false, message: 'it is not a JSON object' };
  const table: ArtTable = new Map();
  if (raw.art === undefined) return { ok: true, table };
  if (raw.schema !== ART_SCHEMA) return { ok: false, message: `"schema" must be "${ART_SCHEMA}"` };
  if (!isRecord(raw.art)) return { ok: false, message: '"art" must map keys to their variants' };
  const keys = Object.entries(raw.art);
  if (keys.length > MAX_KEYS) return { ok: false, message: `it has more than ${MAX_KEYS} keys` };
  for (const [written, value] of keys) {
    const key = written.startsWith('art:') ? written.slice(4) : written;
    if (!ART_KEY.test(key)) return { ok: false, message: `"${written.slice(0, 80)}" is not an art key` };
    const variants = variantsOf(value);
    if (typeof variants === 'string') return { ok: false, message: `${key}: ${variants}` };
    table.set(key, variants);
  }
  return { ok: true, table };
}

/** The library with the source's manifest over it: for each key and variant, the source's entry wins. */
export function mergeArtTables(library: ArtTable, own: ArtTable): ArtTable {
  const merged: ArtTable = new Map([...library].map(([key, variants]) => [key, new Map(variants)]));
  for (const [key, variants] of own) {
    const into = merged.get(key) ?? new Map<string, ArtEntry>();
    for (const [variant, entry] of variants) {
      into.set(variant, entry);
    }
    merged.set(key, into);
  }
  return merged;
}
