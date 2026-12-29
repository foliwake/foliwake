// `foliwake data backup --instance`: one archive that brings a lost server back. Beside the data folder it holds the
// instance's `.env` and `compose.yaml`, the files `--include` names, and a manifest (manifest.ts).
//
// The server is not stopped. A copy is good when no operation ran and nothing changed from before it to after it
// (change-watch.ts); another one is thrown away and made again (attempts.ts). The finished file is read once more, with
// the check that a restore makes, before it gets its name.
//
// The lock of the folder (withBackupLock) keeps out every other backup, also the one that `foliwake docker update`
// makes before it switches the image: the update then stops. A server that starts during the backup ends it, since the
// image that the caller named may no longer be the one that runs.
import { randomBytes } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, linkSync, mkdirSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

import { engineIdentity } from '../../shared/engine-identity.js';
import { type ProjectConfig, loadProjectConfig } from '../../sites/config.js';
import { CONFIG_FILE } from '../one-port/first-start.js';
import { type ServerStartRecord, readServerStart } from '../one-port/server-start.js';
import { checkArchive } from './archive-check.js';
import { type BackupSummary, vacuumInto, writeArchive } from './archive.js';
import { type Attempt, type Clock, SYSTEM_CLOCK, untilUndisturbed } from './attempts.js';
import { withBackupLock } from './backup-lock.js';
import { type ChangeWatch, watchChanges } from './change-watch.js';
import { DataBackupError, PRIVATE_FILE, PRIVATE_FOLDER, filesOf, isInside, isSqlite } from './data-files.js';
import { hashFile } from './file-hash.js';
import {
  type ArchivedFile,
  type DiscardedCopy,
  INCLUDED,
  INSTANCE,
  type InstanceManifest,
  SETTINGS_FILES,
  type ServerImage,
} from './manifest.js';
import { giveToOwnerOf } from './owner.js';
import { runningWork } from './running-work.js';
import { type SiteFacts, siteFacts } from './site-facts.js';

export interface InstanceBackupRequest {
  dataDir: string;
  outFile: string;
  /** The folder with the instance's `.env` and `compose.yaml`. */
  instanceDir: string;
  include?: readonly string[];
  image?: ServerImage;
  clock?: Clock;
  log?: (line: string) => void;
}

export interface InstanceBackupSummary extends BackupSummary {
  sites: number;
  bytes: number;
  discarded: number;
}

/** A file outside the data folder that the archive takes, and its name below `.instance/`. */
interface OutsideFile {
  source: string;
  name: string;
}

interface Included extends OutsideFile {
  /** As the caller named it. */
  path: string;
}

function assertRegularFile(file: string, what: string): void {
  const stats = statSync(file, { throwIfNoEntry: false });
  if (!stats) throw new DataBackupError(`${what}: ${file} does not exist.`);
  if (!stats.isFile()) throw new DataBackupError(`${what}: ${file} is not a file.`);
}

function settingsOf(instanceDir: string): OutsideFile[] {
  return SETTINGS_FILES.map((name) => {
    const source = path.join(instanceDir, name);
    assertRegularFile(source, '--instance needs the folder with .env and compose.yaml');
    return { source, name };
  });
}

/** Each included file keeps its whole path below `include/`, so two files of one name do not meet. */
function includedOf(files: readonly string[]): Included[] {
  const included = [...new Set(files.map((file) => path.resolve(file)))].map((source) => {
    assertRegularFile(source, '--include');
    const place = source.slice(path.parse(source).root.length).split(path.sep).join('/');
    return { source, path: source, name: `${INCLUDED}/${place}` };
  });
  const unusable = included.find(({ name }) => !isInside(name));
  if (unusable) throw new DataBackupError(`--include: ${unusable.path} cannot be the name of a file in an archive.`);
  return included;
}

/** Copies the outside files into the staging folder; their names in it. */
function stageOutside(staging: string, outside: readonly OutsideFile[]): string[] {
  return outside.map(({ source, name }) => {
    const target = path.join(staging, INSTANCE, name);
    mkdirSync(path.dirname(target), { recursive: true, mode: PRIVATE_FOLDER });
    copyFileSync(source, target);
    chmodSync(target, PRIVATE_FILE);
    return `${INSTANCE}/${name}`;
  });
}

function hashesOf(dataDir: string, files: readonly string[]): Record<string, ArchivedFile> {
  // Without a prototype: a file may have any name.
  const hashes: Record<string, ArchivedFile> = Object.create(null);
  for (const rel of files) hashes[rel] = hashFile(path.join(dataDir, rel));
  return hashes;
}

const totalsOf = (files: Record<string, ArchivedFile>): InstanceManifest['totals'] => {
  const sizes = Object.values(files).map(({ size }) => size);
  return { files: sizes.length, bytes: sizes.reduce((sum, size) => sum + size, 0) };
};

interface Prepared {
  request: InstanceBackupRequest;
  clock: Clock;
  settings: OutsideFile[];
  included: Included[];
  server: ServerStartRecord | null;
}

function manifestFor(
  { request, clock, included, server }: Prepared,
  files: Record<string, ArchivedFile>,
  copy: { databases: string[]; sites: SiteFacts[]; discarded: readonly DiscardedCopy[] },
): InstanceManifest {
  return {
    version: 2,
    databases: copy.databases,
    madeAt: clock.now().toISOString(),
    engine: engineIdentity(),
    server,
    image: request.image ?? { ref: null, digest: null },
    sites: copy.sites,
    discarded: [...copy.discarded],
    include: included.map(({ path: given, name }) => ({ path: given, name: name.slice(INCLUDED.length + 1) })),
    totals: totalsOf(files),
    files,
  };
}

/** The sites of the server's configuration; it is read from the live folder, while that is watched. */
async function projectOf(dataDir: string): Promise<ProjectConfig> {
  const file = path.join(dataDir, CONFIG_FILE);
  if (!existsSync(file))
    throw new DataBackupError(`${dataDir} is not the data folder of a server (no ${CONFIG_FILE}).`);
  return loadProjectConfig({ file });
}

const running = (watch: ChangeWatch, clock: Clock): string | null => {
  const work = runningWork(watch.databases.values(), clock.now().getTime());
  return work.length > 0 ? `running: ${work.join(', ')}` : null;
};

/** One copy into `outFile`, while `watch` watches. */
async function copyInto(
  prepared: Prepared,
  outFile: string,
  { watch, files, discarded }: { watch: ChangeWatch; files: string[]; discarded: readonly DiscardedCopy[] },
): Promise<InstanceBackupSummary> {
  const { dataDir } = prepared.request;
  const databases = [...watch.databases.keys()];
  if (databases.some((rel) => rel.startsWith(`${INSTANCE}/`))) {
    throw new DataBackupError(`The data folder has databases in ${INSTANCE}/, a name that the archive needs itself.`);
  }
  const databaseAt = (file: string): DatabaseSync | null =>
    watch.databases.get(path.relative(dataDir, file).split(path.sep).join('/')) ?? null;
  const sites = siteFacts(await projectOf(dataDir), dataDir, databaseAt);
  const plain = files.filter((rel) => !watch.databases.has(rel));
  let bytes = 0;
  const summary = await writeArchive(dataDir, outFile, {
    databases,
    plain,
    copyDatabase: (rel, target) => vacuumInto(watch.databases.get(rel)!, target),
    stage: (staging) => stageOutside(staging, [...prepared.settings, ...prepared.included]),
    manifest: (staged) => {
      const manifest = manifestFor(prepared, hashesOf(dataDir, [...plain, ...staged]), { databases, sites, discarded });
      bytes = manifest.totals.bytes;
      return manifest;
    },
  });
  return { ...summary, sites: sites.length, bytes, discarded: discarded.length };
}

/** Whether the server started again since this backup began: its image may be another one now. */
function assertSameServer({ request, server }: Prepared): void {
  if (readServerStart(request.dataDir)?.startedAt === server?.startedAt) return;
  throw new DataBackupError(
    'No backup was made: the server was started while it ran (`foliwake docker update`, or a restart). Run it again.',
  );
}

/** Lists the folder and watches it; null when a listed file was gone before the watch began. */
function beginWatch({ request, settings, included }: Prepared): { watch: ChangeWatch; files: string[] } | null {
  const { dataDir } = request;
  const files = filesOf(dataDir);
  try {
    // Before the watch opens a database: closing any other handle on its file would drop SQLite's locks on it.
    const databases = files.filter((rel) => isSqlite(path.join(dataDir, rel)));
    const others = [...settings, ...included].map(({ source }) => source);
    return { files, watch: watchChanges(dataDir, { files, databases, others }) };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

async function attempt(
  prepared: Prepared,
  outFile: string,
  discarded: readonly DiscardedCopy[],
): Promise<Attempt<InstanceBackupSummary>> {
  const { clock } = prepared;
  assertSameServer(prepared);
  const begun = beginWatch(prepared);
  if (begun === null) return { discarded: 'files came or went' };
  const { watch, files } = begun;
  try {
    const before = running(watch, clock);
    if (before !== null) return { discarded: before };
    const copied = await copyInto(prepared, outFile, { watch, files, discarded }).then(
      (value) => ({ value }),
      (error: unknown) => ({ error }),
    );
    assertSameServer(prepared);
    const disturbed = watch.change() ?? running(watch, clock);
    if (disturbed !== null) return { discarded: disturbed };
    if ('error' in copied) throw copied.error;
    return copied;
  } finally {
    watch.close();
  }
}

/** Gives the finished archive its name, never over a file that came there meanwhile. */
function putNew(part: string, outFile: string): void {
  try {
    linkSync(part, outFile);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw existsAlready(outFile);
    // A file system without links; copied and not moved, so that a file that is there refuses it.
    copyFileSync(part, outFile, 1 /* COPYFILE_EXCL */);
    chmodSync(outFile, PRIVATE_FILE);
  }
}

const existsAlready = (file: string): DataBackupError => new DataBackupError(`${file} exists already.`);

/** Writes the archive of an instance to the new file `outFile` (0600), or nothing. */
export async function backupInstance(request: InstanceBackupRequest): Promise<InstanceBackupSummary> {
  const { dataDir, outFile, clock = SYSTEM_CLOCK, log = () => {} } = request;
  if (!existsSync(dataDir)) throw new DataBackupError(`${dataDir} does not exist.`);
  if (existsSync(outFile)) throw existsAlready(outFile);
  const settings = settingsOf(request.instanceDir);
  const included = includedOf(request.include ?? []);
  const part = path.join(path.dirname(outFile), `.${path.basename(outFile)}.${randomBytes(6).toString('hex')}.part`);
  return withBackupLock(dataDir, async () => {
    const prepared = { request, clock, settings, included, server: readServerStart(dataDir) };
    try {
      const summary = await untilUndisturbed((discarded) => attempt(prepared, part, discarded), { clock, log });
      await checkArchive(part);
      giveToOwnerOf(path.dirname(outFile), part);
      putNew(part, outFile);
      return summary;
    } finally {
      rmSync(part, { force: true });
    }
  });
}
