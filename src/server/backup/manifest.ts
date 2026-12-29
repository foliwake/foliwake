// What `foliwake-backup.json` in an archive says. Version 1 (`data backup`) names the databases, whose copies
// lie beside it. Version 2 (`data backup --instance`) adds what brings a lost server back: the instance's settings,
// the image, the sites, and the size and hash of every file. It never holds a secret: names, addresses and hashes.
// An engine that knows version 1 alone restores the data of a version 2 archive, without the settings.
import type { ServerStartRecord } from '../one-port/server-start.js';
import { DataBackupError, SNAPSHOTS, isInside } from './data-files.js';
import type { SiteFacts } from './site-facts.js';

/** The folder of the settings, in SNAPSHOTS: no database of the data folder may have its name. */
export const INSTANCE = '.instance';
export const ENV_FILE = '.env';
export const COMPOSE_FILE = 'compose.yaml';
/** Both are in every instance archive. */
export const SETTINGS_FILES = [ENV_FILE, COMPOSE_FILE] as const;
export const INCLUDED = 'include';

/** The image the server runs, as the caller names it: only the Docker engine knows it. */
export interface ServerImage {
  ref: string | null;
  digest: string | null;
}

export interface ArchivedFile {
  size: number;
  sha256: string;
}

/** A copy that was thrown away, and why. */
export interface DiscardedCopy {
  at: string;
  reason: string;
}

export interface InstanceManifest {
  version: 2;
  databases: string[];
  madeAt: string;
  /** The engine that made the backup. */
  engine: ServerStartRecord['engine'];
  /** Null: no server of an engine that records its starts ran on this data. */
  server: ServerStartRecord | null;
  image: ServerImage;
  sites: SiteFacts[];
  /** The copies thrown away before this one. */
  discarded: DiscardedCopy[];
  /** The files that `--include` named: the path as given, and the file's name below `include/`. */
  include: { path: string; name: string }[];
  totals: { files: number; bytes: number };
  /** Every file of the archive but this one, by its name in the archive. */
  files: Record<string, ArchivedFile>;
}

export type Manifest = { version: 1; databases: string[] } | InstanceManifest;

const damaged = (): DataBackupError => new DataBackupError('The backup manifest is damaged.');

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** The databases a manifest names: relative paths inside the folder only, each once. */
function databasesOf(manifest: Record<string, unknown>): string[] {
  const { databases } = manifest;
  const isPlace = (rel: unknown) => isInside(rel) && rel.split('/')[0] !== SNAPSHOTS;
  if (!Array.isArray(databases) || !databases.every(isPlace)) throw damaged();
  if (new Set(databases).size !== databases.length) throw damaged();
  return databases as string[];
}

const isArchivedFile = (value: unknown): boolean =>
  isObject(value) &&
  Number.isSafeInteger(value.size) &&
  typeof value.sha256 === 'string' &&
  /^[0-9a-f]{64}$/.test(value.sha256);

const isIncluded = (value: unknown): boolean =>
  isObject(value) && typeof value.path === 'string' && isInside(value.name);

/** The parts of a version 2 manifest that a restore acts on; the rest of it is only shown. */
function isInstanceManifest(manifest: Record<string, unknown>): boolean {
  const { files, include, engine, image, madeAt } = manifest;
  if (!isObject(files) || !Object.values(files).every(isArchivedFile)) return false;
  if (!Array.isArray(include) || !include.every(isIncluded)) return false;
  return isObject(engine) && isObject(image) && typeof madeAt === 'string';
}

function parsed(text: string): Record<string, unknown> {
  let manifest: unknown;
  try {
    manifest = JSON.parse(text);
  } catch {
    throw damaged();
  }
  if (!isObject(manifest)) throw damaged();
  return manifest;
}

/** The manifest of an archive, checked. One without a version is of version 1. */
export function manifestOf(text: string): Manifest {
  const manifest = parsed(text);
  const databases = databasesOf(manifest);
  const version = manifest.version ?? 1;
  if (version === 1) return { version, databases };
  if (version !== 2) {
    throw new DataBackupError(
      'A newer Foliwake made this backup: restore it with the image that made it, or a newer one.',
    );
  }
  if (!isInstanceManifest(manifest)) throw damaged();
  return { ...(manifest as unknown as InstanceManifest), databases };
}
