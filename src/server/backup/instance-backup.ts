// `foliwake data backup --instance`: one archive that brings a lost server back. Beside the data folder it holds the
// instance's `.env` and `compose.yaml`, the files `--include` names, a manifest (manifest.ts) and a list of all files
// with their hashes (file-list.ts).
//
// The server is not stopped. A copy is good when no operation ran and nothing changed from before it to after it
// (change-watch.ts); another one is thrown away and made again (attempts.ts). The finished file is read once more, with
// the reader that a restore uses, and the settings are compared again after that, before it gets its name.
//
// The lock of the folder (withBackupLock) keeps out every other backup and restore of the data. It does not cover a
// whole `foliwake docker update`: that takes it only for the backup it makes first. So a server that starts during the
// backup ends it, and settings that change during it make the copy again.
import { randomBytes } from 'node:crypto';
import { existsSync, openSync, readSync, closeSync, readlinkSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { engineIdentity } from '../../shared/engine-identity.js';
import { moveToNew } from '../../shared/publish-file.js';
import type { ProjectConfig } from '../../sites/config.js';
import { storedSitesIn } from '../../tabular/stored-sites.js';
import { type ServerStartRecord, readServerStart } from '../one-port/server-start.js';
import { readArchive } from './archive-reader.js';
import { type BackupSummary, stageManifest, stagingFolder, vacuumInto, writeArchive } from './archive.js';
import { type Attempt, type Clock, SYSTEM_CLOCK, untilUndisturbed } from './attempts.js';
import { finishDecidedSwap, withBackupLock } from './data-locks.js';
import { type ChangeWatch, watchChanges } from './change-watch.js';
import {
  DataBackupError,
  type DataListing,
  FILE_LIST,
  PRIVATE_FILE,
  SNAPSHOTS,
  checkLinks,
  isInside,
  isSqlite,
  listData,
  withoutSideFiles,
} from './data-files.js';
import { hashFile } from './file-hash.js';
import { type Listed, listLine } from './file-list.js';
import {
  type DiscardedCopy,
  INCLUDED,
  INSTANCE,
  type InstanceManifest,
  SETTINGS_FILES,
  type ServerImage,
} from './manifest.js';
import { giveToOwnerOf } from './owner.js';
import { copyPrivately } from './private-copy.js';
import { runningWork } from './running-work.js';
import { readServerProject } from './server-project.js';
import { type SiteFacts, siteFacts } from './site-facts.js';
import { doOverlap } from './places.js';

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

/** Whether a database keeps its last commits in a file beside it (bytes 18 and 19 of its header). */
function isInWalMode(file: string): boolean {
  const fd = openSync(file, 'r');
  try {
    const versions = Buffer.alloc(2);
    return readSync(fd, versions, 0, 2, 18) === 2 && versions.includes(2);
  } finally {
    closeSync(fd);
  }
}

/** Whether SQLite opens the database here, with what lies beside it, without writing to it. */
function isReadable(file: string): boolean {
  try {
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      return db.prepare('SELECT count(*) FROM sqlite_master').get() !== undefined;
    } finally {
      db.close();
    }
  } catch {
    return false;
  }
}

const includeDump = (file: string): DataBackupError =>
  new DataBackupError(
    `--include: ${file} is a SQLite database that cannot be copied safely here: it cannot be opened, or its last changes ` +
      'may be in a file beside it that is missing. Include a finished dump of it (`sqlite3 <file> ".backup <dump>"`).',
  );

/** The included files that are databases, by their header: they are copied as the server's own ones are. */
function databasesAmong(files: readonly OutsideFile[]): string[] {
  const databases = files.map(({ source }) => source).filter(isSqlite);
  const isUnsafe = (file: string) => (isInWalMode(file) && !existsSync(`${file}-wal`)) || !isReadable(file);
  const unsafe = databases.find(isUnsafe);
  if (unsafe !== undefined) throw includeDump(unsafe);
  return databases;
}

/** Copies the outside files into the staging folder; their names in it. */
function stageOutside(staging: string, outside: readonly OutsideFile[], watch: ChangeWatch): string[] {
  return outside.map(({ source, name }) => {
    const target = path.join(staging, INSTANCE, name);
    stagingFolder(staging, path.dirname(target));
    const database = watch.otherDatabases.get(source);
    if (!database) copyPrivately(source, target);
    else {
      writeFileSync(target, '', { mode: PRIVATE_FILE, flag: 'wx' });
      try {
        vacuumInto(database, target);
      } catch {
        throw includeDump(source);
      }
    }
    return `${INSTANCE}/${name}`;
  });
}

/** Writes the list of every file and link of the archive; how many files it names, and their size. */
function stageList(dataDir: string, files: readonly string[], links: readonly string[]): InstanceManifest['totals'] {
  const totals = { files: files.length + links.length, bytes: 0 };
  const lines = files.map((rel) => {
    const hashed = hashFile(path.join(dataDir, rel));
    totals.bytes += hashed.size;
    return listLine(rel, hashed);
  });
  for (const rel of links)
    lines.push(listLine(rel, { target: readlinkSync(path.join(dataDir, rel)) } satisfies Listed));
  writeFileSync(path.join(dataDir, SNAPSHOTS, FILE_LIST), lines.join(''), { mode: PRIVATE_FILE });
  return totals;
}

interface Prepared {
  request: InstanceBackupRequest;
  clock: Clock;
  settings: OutsideFile[];
  included: Included[];
  server: ServerStartRecord | null;
}

/** One attempt: what is watched, and what was found when the watch began. */
interface Begun {
  watch: ChangeWatch;
  plain: DataListing;
  project: ProjectConfig;
  sites: SiteFacts[];
}

function manifestFor(
  { request, clock, included, server }: Prepared,
  copy: Pick<InstanceManifest, 'databases' | 'sites' | 'discarded' | 'totals' | 'list'>,
): InstanceManifest {
  return {
    version: 2,
    madeAt: clock.now().toISOString(),
    engine: engineIdentity(),
    server,
    image: request.image ?? { ref: null, digest: null },
    include: included.map(({ path: given, name }) => ({ path: given, name: name.slice(INCLUDED.length + 1) })),
    ...copy,
  };
}

const connectionAt =
  (dataDir: string, watch: ChangeWatch) =>
  (file: string): DatabaseSync | null =>
    watch.databases.get(path.relative(dataDir, file).split(path.sep).join('/')) ?? null;

/** The sites of the server, through the connection that is watched: no other one is opened on its database. */
function projectOf(dataDir: string, watch: ChangeWatch): Promise<ProjectConfig> {
  return readServerProject(dataDir, (file) => {
    const db = connectionAt(dataDir, watch)(file);
    if (!db) throw new DataBackupError(`The server's database of accounts and sites is missing (${file}).`);
    return storedSitesIn(db, file);
  });
}

/** One copy into `outFile`, while `watch` watches. */
async function copyInto(
  prepared: Prepared,
  outFile: string,
  { watch, plain, sites }: Begun,
  discarded: readonly DiscardedCopy[],
): Promise<InstanceBackupSummary> {
  const { dataDir } = prepared.request;
  const databases = [...watch.databases.keys()];
  if (databases.some((rel) => rel.startsWith(`${INSTANCE}/`))) {
    throw new DataBackupError(`The data folder has databases in ${INSTANCE}/, a name that the archive needs itself.`);
  }
  let bytes = 0;
  const summary = await writeArchive(dataDir, outFile, {
    databases,
    plain,
    copyDatabase: (rel, target) => vacuumInto(watch.databases.get(rel)!, target),
    stage: (staging) => {
      const outside = stageOutside(staging, [...prepared.settings, ...prepared.included], watch);
      const staged = [...databases, ...outside].map((name) => `${SNAPSHOTS}/${name}`);
      const totals = stageList(dataDir, [...plain.files, ...staged], plain.links);
      const list = hashFile(path.join(staging, FILE_LIST));
      const copy = { databases, sites, discarded: [...discarded], totals, list };
      bytes = totals.bytes;
      return [stageManifest(staging, manifestFor(prepared, copy)), FILE_LIST, ...outside];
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
function beginWatch({ request, settings, included }: Prepared): { watch: ChangeWatch; plain: DataListing } | null {
  const { dataDir } = request;
  const others = { files: [...settings, ...included].map(({ source }) => source), databases: databasesAmong(included) };
  try {
    const listing = listData(dataDir);
    // Before the watch opens a database: closing any other handle on its file would drop SQLite's locks on it.
    const databases = listing.files.filter((rel) => isSqlite(path.join(dataDir, rel)));
    const watch = watchChanges(dataDir, { listing, databases, others });
    const known = new Set(databases);
    const files = withoutSideFiles(listing.files, known).filter((rel) => !known.has(rel));
    return { watch, plain: { ...listing, files } };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/** The copy, unless something ran or changed; a failure of a copy that was disturbed is no failure of the backup. */
async function copyUndisturbed(
  prepared: Prepared,
  outFile: string,
  begun: Pick<Begun, 'watch' | 'plain'>,
  discarded: readonly DiscardedCopy[],
): Promise<Attempt<InstanceBackupSummary>> {
  const { watch } = begun;
  const { dataDir } = prepared.request;
  const project = await projectOf(dataDir, watch);
  const running = (): string | null => {
    const work = runningWork(project, connectionAt(dataDir, watch), prepared.clock.now().getTime());
    return work.length > 0 ? `running: ${work.join(', ')}` : null;
  };
  const before = running();
  if (before !== null) return { discarded: before };
  const copied = await (async () => {
    checkLinks(dataDir, begun.plain.links);
    const sites = siteFacts(project, dataDir, connectionAt(dataDir, watch));
    return copyInto(prepared, outFile, { ...begun, project, sites }, discarded);
  })().then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );
  assertSameServer(prepared);
  const disturbed = watch.change() ?? running();
  if (disturbed !== null) return { discarded: disturbed };
  if ('error' in copied) throw copied.error;
  await readArchive(outFile);
  // The reading takes a while, in which an update may have written other settings.
  assertSameServer(prepared);
  const late = watch.otherChange();
  return late === null ? copied : { discarded: late };
}

async function attempt(
  prepared: Prepared,
  outFile: string,
  discarded: readonly DiscardedCopy[],
): Promise<Attempt<InstanceBackupSummary>> {
  assertSameServer(prepared);
  const begun = beginWatch(prepared);
  if (begun === null) return { discarded: 'files came or went' };
  try {
    return await copyUndisturbed(prepared, outFile, begun, discarded);
  } finally {
    begun.watch.close();
  }
}

/** Gives the finished archive its name, never over a file that came there meanwhile. */
function putNew(part: string, outFile: string): void {
  try {
    moveToNew(part, outFile);
  } catch (error) {
    throw (error as NodeJS.ErrnoException).code === 'EEXIST' ? existsAlready(outFile) : error;
  }
}

const existsAlready = (file: string): DataBackupError => new DataBackupError(`${file} exists already.`);

/** Writes the archive of an instance to the new file `outFile` (0600), or nothing. */
export async function backupInstance(request: InstanceBackupRequest): Promise<InstanceBackupSummary> {
  const { dataDir, outFile, clock = SYSTEM_CLOCK, log = () => {} } = request;
  if (!existsSync(dataDir)) throw new DataBackupError(`${dataDir} does not exist.`);
  if (existsSync(outFile)) throw existsAlready(outFile);
  if (await doOverlap(dataDir, outFile)) {
    throw new DataBackupError(`${outFile} lies in the data folder: the archive needs a place outside of it.`);
  }
  const settings = settingsOf(request.instanceDir);
  const included = includedOf(request.include ?? []);
  const part = path.join(path.dirname(outFile), `.${path.basename(outFile)}.${randomBytes(6).toString('hex')}.part`);
  return withBackupLock(dataDir, async () => {
    await finishDecidedSwap(dataDir);
    const prepared = { request, clock, settings, included, server: readServerStart(dataDir) };
    try {
      const summary = await untilUndisturbed((discarded) => attempt(prepared, part, discarded), { clock, log });
      giveToOwnerOf(path.dirname(outFile), part);
      putNew(part, outFile);
      return summary;
    } finally {
      rmSync(part, { force: true });
    }
  });
}
