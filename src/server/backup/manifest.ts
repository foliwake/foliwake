// What `foliwake-backup.json` in an archive says. Version 1 (`data backup`) names the databases, whose copies
// lie beside it. Version 2 (`data backup --instance`) adds what brings a lost server back: the instance's settings,
// the image, the sites, and the hash of the list of every file (file-list.ts). It never holds a secret: names,
// addresses and hashes. An engine that knows version 1 alone restores the data of a version 2 archive, without the
// settings.
import { z } from 'zod';

import { commitForm, positionForm } from '../../shared/engine-version.js';
import { DataBackupError, SNAPSHOTS, isInside } from './data-files.js';
import type { SiteFacts } from './site-facts.js';

export const MAX_MANIFEST_BYTES = 16 * 1024 * 1024;

/** The folder of the settings, in SNAPSHOTS: no database of the data folder may have its name. */
export const INSTANCE = '.instance';
export const ENV_FILE = '.env';
export const COMPOSE_FILE = 'compose.yaml';
/** Both are in every instance archive. */
export const SETTINGS_FILES = [ENV_FILE, COMPOSE_FILE] as const;
export const INCLUDED = 'include';

/** A text that a restore prints: no control character may reach the terminal. */
const shown = z
  .string()
  .max(2000)
  .regex(/^[^\u0000-\u001f\u007f-\u009f]*$/); // eslint-disable-line no-control-regex
const place = z.string().refine(isInside);
const databases = z
  .array(place.refine((rel) => rel.split('/')[0] !== SNAPSHOTS && rel.split('/')[0] !== INSTANCE))
  .refine((names) => new Set(names).size === names.length);
const count = z.number().int().nonnegative();
const isWhole = (commit: unknown, position: unknown): boolean =>
  ((commit ?? null) === null) === ((position ?? null) === null);

/**
 * An engine as records name it. Engines before the commit and the position were known wrote neither. One of them that
 * is wrong or alone makes both unknown, so that nothing is ordered by it; it never makes an archive unreadable.
 */
export const engineRecord = z
  .object({
    version: shown,
    build: shown.nullable(),
    commit: commitForm.nullish().catch(null),
    position: positionForm.nullish().catch(null),
  })
  .transform((engine) =>
    isWhole(engine.commit, engine.position) ? engine : { ...engine, commit: null, position: null },
  );

const instanceManifest = z.object({
  version: z.literal(2),
  databases,
  madeAt: shown,
  /** The engine that made the backup. */
  engine: engineRecord,
  /** The server's last start on this data (one-port/server-start.ts); null: its engine did not record it. */
  server: z.object({ engine: engineRecord, startedAt: shown, image: shown.nullable() }).nullable(),
  /** The image as the caller of the backup named it: only the Docker engine knows its digest. */
  image: z.object({ ref: shown.nullable(), digest: shown.nullable() }),
  sites: z.array(z.looseObject({ id: shown })),
  /** The copies thrown away before this one, and why. */
  discarded: z.array(z.object({ at: shown, reason: z.string() })),
  /** The files that `--include` named: the path as given, and the file's name below `include/`. */
  include: z
    .array(z.object({ path: shown, name: place }))
    .refine((files) => new Set(files.map(({ name }) => name)).size === files.length),
  totals: z.object({ files: count, bytes: count }),
  /** The list of files: its size and hash. */
  list: z.object({ size: count, sha256: z.string() }),
});

export type DiscardedCopy = z.infer<typeof instanceManifest>['discarded'][number];
export type EngineRecord = z.infer<typeof engineRecord>;
export type ServerImage = z.infer<typeof instanceManifest>['image'];
/** As it is written. */
export type InstanceManifest = Omit<z.infer<typeof instanceManifest>, 'sites'> & { sites: SiteFacts[] };
/** As it is read: of the sites only the ids are checked. `settingsNames`: their files, below SNAPSHOTS. */
export type ReadInstanceManifest = z.infer<typeof instanceManifest> & { settingsNames: string[] };
export type Manifest = { version: 1; databases: string[] } | ReadInstanceManifest;

const damaged = (): DataBackupError => new DataBackupError('The backup manifest is damaged.');

function parsed(text: string): { version?: unknown } {
  let manifest: unknown;
  try {
    manifest = JSON.parse(text);
  } catch {
    throw damaged();
  }
  if (typeof manifest !== 'object' || manifest === null) throw damaged();
  return manifest;
}

function instanceOf(value: unknown): ReadInstanceManifest {
  const result = instanceManifest.safeParse(value);
  if (!result.success) throw damaged();
  const included = result.data.include.map(({ name }) => `${INCLUDED}/${name}`);
  return { ...result.data, settingsNames: [...SETTINGS_FILES, ...included].map((name) => `${INSTANCE}/${name}`) };
}

/** The manifest of an archive, checked. One without a version is of version 1. */
export function manifestOf(text: string): Manifest {
  const manifest = parsed(text);
  const version = manifest.version ?? 1;
  if (version === 2) return instanceOf(manifest);
  if (version !== 1) {
    throw new DataBackupError(
      'A newer Foliwake made this backup: restore it with the image that made it, or a newer one.',
    );
  }
  const result = z.object({ databases }).safeParse(manifest);
  if (!result.success) throw damaged();
  return { version, databases: result.data.databases };
}
