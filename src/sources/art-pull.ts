// `foliwake art pull`: a local copy of the Drive art folder of a git-markdown source
// (`settings.driveImages`), for `foliwake dev`, `page check` and Markdown editors, which read the
// images as ordinary files below the pages folder. Read-only towards Drive and Git.
//
// The source's settings and credentials are the sync's: credentials come from the credential
// resolver (src/credentials/provider.ts), requests go through the engine's approved fetch, every
// credential part the plugin registers is redacted from what is printed. The listing and the
// verified downloads are the plugin's (`@foliwake/git-markdown/art-tree`); this module owns the
// target folder and its manifest (./art-local.ts). Incremental: a file whose Drive ID and checksum
// equal the manifest's, and whose bytes on disk are still the ones written, is not downloaded.
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { ART_FOLDER } from '../content/art-keys.js';

import type { CredentialProvider } from '../credentials/provider.js';
import { type FetchBudget, type NetworkPolicy, createApprovedFetch } from './approved-fetch.js';
import {
  ArtPathError,
  type ArtManifest,
  assertTargetFolder,
  MANIFEST_FILE,
  type ManifestEntry,
  localDigest,
  placeOf,
  readArtManifest,
  removeIfUnchanged,
  sha256Of,
  writeArtManifest,
  writeAtomically,
} from './art-local.js';
import { resolvePluginSource } from './config.js';
import { DEFAULT_LIMITS } from './coordinator.js';
import type { OperationContext } from './plugin-api.js';
import type { PluginRegistry } from './registry.js';
import { SecretSet } from './secrets.js';
import { type SourceSite, findSource } from './snapshots.js';
import { credentialsOf } from './source-credentials.js';

const PLUGIN = 'git-markdown';
const DEFAULT_TIMEOUT_MS = 30 * 60 * 1000;

interface DriveImage {
  id: string;
  md5: string | null;
  sha256: string | null;
  size: number | null;
}
interface ArtFile {
  path: string;
  image: DriveImage;
}
interface Problem {
  code: string;
  message: string;
}
type Read = { ok: true; bytes: Uint8Array } | { ok: false; problem: Problem };
/** `incomplete`: some entries could not be listed, so nothing may be removed. */
type Listing = { files: ArtFile[]; skipped: Array<{ path: string; reason: string }>; incomplete?: boolean };
interface ArtTree {
  prefix: string;
  folderId: string;
  manifest: string;
  list(op: OperationContext): Promise<Listing>;
  listKeys(op: OperationContext, own: Uint8Array | null, countries: readonly string[] | null): Promise<Listing>;
  read(op: OperationContext, file: ArtFile, maxBytes: number): Promise<Read>;
}
interface ArtTreeModule {
  openArtTree(options: {
    settings: Readonly<Record<string, unknown>>;
    credentials: Readonly<Record<string, string>>;
    registerSecret: (value: string) => void;
    settle?: { attempts: number; delayMs: number };
  }): Promise<ArtTree>;
}

export interface ArtPullOptions {
  registry: PluginRegistry;
  credentials: CredentialProvider;
  /** The source's pages folder in the working copy (absolute); null: the current folder. */
  root?: string | null;
  /** The folder of the path mirror (absolute); null: `<root>/<prefix>`. */
  to: string | null;
  /** Art keys: only `default` and these country variants (absent: every variant). */
  countries?: readonly string[] | null;
  /** How Google is reached (tests route to a local fake); default: public addresses only. */
  network?: NetworkPolicy;
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Test seam: how an image still being saved is read again. */
  settle?: { attempts: number; delayMs: number };
}

export interface ArtPullReport {
  source: string;
  folderId: string;
  target: string;
  listed: number;
  downloaded: string[];
  unchanged: number;
  removed: string[];
  /** Files this command wrote that changed locally: neither replaced nor removed. */
  keptLocal: string[];
  skipped: Array<{ path: string; reason: string }>;
  failed: Array<{ path: string; code: string; message: string }>;
}

/** The path mirror (`<prefix>/`) and the art keys (`_art/`), each with its own record. */
export type ArtPullResult = ArtPullReport & { keys: ArtPullReport };

type Site = Pick<SourceSite, 'id' | 'sources'>;

function emptyReport(source: string, folderId: string, target: string): ArtPullReport {
  const lists = { downloaded: [], removed: [], keptLocal: [], skipped: [], failed: [] };
  return { source, folderId, target, listed: 0, unchanged: 0, ...lists };
}

/** A refused command (unknown source, another plugin, no art folder, missing credentials). */
export class ArtPullError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

interface Pull {
  tree: ArtTree;
  list: () => Promise<Listing>;
  op: OperationContext;
  target: string;
  manifest: ArtManifest;
  report: ArtPullReport;
}

/** The source's art tree, with its credentials resolved and their parts registered as secrets. */
async function openTree(site: Site, sourceId: string, options: ArtPullOptions, secrets: SecretSet): Promise<ArtTree> {
  const source = findSource(site, sourceId);
  if (source.plugin !== PLUGIN) {
    const message = `source "${sourceId}" is a ${source.plugin} source; art pull needs a git-markdown source`;
    throw new ArtPullError('ART_PULL_UNSUPPORTED', message);
  }
  const resolved = resolvePluginSource(source, options.registry);
  if (!resolved.ok) throw new ArtPullError(resolved.code, resolved.message);
  const credentials = await credentialsOf(resolved, options.credentials, site.id);
  if (!credentials.ok) throw new ArtPullError('SOURCE_CONFIG_INVALID', credentials.message);
  secrets.addEngineSecret(...Object.values(credentials.values));
  const specifier: string = '@foliwake/git-markdown/art-tree';
  const module = (await import(specifier)) as ArtTreeModule;
  const registerSecret = (value: string): void => secrets.register(value);
  const settle = options.settle ? { settle: options.settle } : {};
  try {
    const { settings } = source;
    return await module.openArtTree({ settings, credentials: credentials.values, registerSecret, ...settle });
  } catch (error) {
    throw asPullError(error, secrets.redact);
  }
}

/** A coded plugin failure as an ArtPullError (its message redacted); anything else is thrown on. */
function asPullError(error: unknown, redact: (text: string) => string): unknown {
  const code = (error as { code?: unknown } | null)?.code;
  if (!(error instanceof Error) || typeof code !== 'string') return error;
  return new ArtPullError(code, redact(error.message));
}

function operationOf(options: ArtPullOptions, secrets: SecretSet, signal: AbortSignal, deadline: number) {
  const limits = { ...DEFAULT_LIMITS };
  const budget: FetchBudget = { requests: 0 };
  const policy = options.network ?? { allowHosts: [] };
  const fetch = createApprovedFetch({ signal, deadline, limits, budget, policy, secrets: secrets.values });
  const logger = { info: () => {}, warn: () => {} };
  return { signal, deadline, limits, scratchDir: '', fetch, logger } as unknown as OperationContext;
}

/**
 * The manifest record of a path: under this exact name, else under another letter case (on a case-insensitive
 * disk that is the same file, so a case-only rename in Drive keeps its record and ownership).
 */
function knownOf(pull: Pull, relative: string): ManifestEntry | undefined {
  const exact = pull.manifest.files[relative];
  if (exact) return exact;
  const lower = relative.toLowerCase();
  return Object.entries(pull.manifest.files).find(([name]) => name.toLowerCase() === lower)?.[1];
}

/** Whether the file on disk is exactly the Drive file the manifest recorded. */
async function isCurrent(pull: Pull, file: ArtFile, place: string): Promise<boolean> {
  const known = knownOf(pull, file.path);
  if (!known || known.id !== file.image.id) return false;
  const { sha256, md5 } = file.image;
  const sameChecksum = sha256 !== null ? known.sha256 === sha256 : known.md5 === md5;
  return sameChecksum && (await localDigest(place)) === known.sha256;
}

type Files = Record<string, ManifestEntry>;

/** The place of a listed file inside the target, or null (reported as failed). */
async function placeOrFail(pull: Pull, relative: string): Promise<string | null> {
  try {
    return await placeOf(pull.target, relative);
  } catch (error) {
    if (!(error instanceof ArtPathError)) throw error;
    pull.report.failed.push({ path: relative, code: error.code, message: error.message });
    return null;
  }
}

/**
 * A file already on disk with Drive's bytes (copied by hand, or by Drive for desktop): recorded without a
 * download, as adopted. An adopted file is updated when Drive changes it, but never removed.
 */
function adopt(pull: Pull, file: ArtFile, local: string, files: Files): void {
  const { id, md5, size } = file.image;
  files[file.path] = { id, sha256: local, md5, size: size ?? 0, adopted: true as const };
  pull.report.unchanged += 1;
}

/** Downloads one file and records it (an adopted file stays adopted). */
async function download(pull: Pull, file: ArtFile, place: string, local: string | null, files: Files) {
  const known = knownOf(pull, file.path);
  const read = await pull.tree.read(pull.op, file, pull.op.limits.maxMediaBytes);
  if (!read.ok) {
    pull.report.failed.push({ path: file.path, code: read.problem.code, message: read.problem.message });
    if (known) files[file.path] = known;
    return;
  }
  if ((await writeAtomically(pull.target, place, read.bytes, local)) === 'changed') {
    // Saved on this computer (or its folder replaced) while the picture was downloaded: left alone.
    pull.report.keptLocal.push(file.path);
    if (known) files[file.path] = known;
    return;
  }
  const { id, md5 } = file.image;
  const adopted = known?.adopted === true ? { adopted: true as const } : {};
  files[file.path] = { id, sha256: sha256Of(read.bytes), md5, size: read.bytes.byteLength, ...adopted };
  pull.report.downloaded.push(file.path);
}

/** One listed file: unchanged, adopted, kept as edited locally, downloaded or failed. */
async function pullFile(pull: Pull, file: ArtFile, files: Files): Promise<void> {
  const place = await placeOrFail(pull, file.path);
  if (place === null) return;
  const known = knownOf(pull, file.path);
  if (known && (await isCurrent(pull, file, place))) {
    files[file.path] = known;
    pull.report.unchanged += 1;
    return;
  }
  const local = await localDigest(place);
  if (local !== null && local === file.image.sha256) return adopt(pull, file, local, files);
  if (local !== null && local !== known?.sha256) {
    // A file this command did not write (or one edited since): never replaced.
    pull.report.keptLocal.push(file.path);
    if (known) files[file.path] = known;
    return;
  }
  await download(pull, file, place, local, files);
}

/**
 * Why a removal must leave a path alone, or null: it is listed, also in another letter case (a case-insensitive
 * disk holds `car.png` and `Car.png` as one file), or it is at or below a skipped path (a duplicate name or a
 * refused folder is not a deleted one).
 */
type Presence = (relative: string) => 'listed' | 'skipped' | null;

function presenceOf(listed: readonly string[], skipped: readonly string[]): Presence {
  const lower = new Set(listed.map((p) => p.toLowerCase()));
  const kept = skipped.map((p) => p.toLowerCase());
  return (relative) => {
    const name = relative.toLowerCase();
    if (lower.has(name)) return 'listed';
    return kept.some((p) => name === p || name.startsWith(`${p}/`)) ? 'skipped' : null;
  };
}

/** Files this command wrote that are no longer in Drive: removed while unchanged on disk (never adopted ones). */
async function removeGone(pull: Pull, presence: Presence, files: Files) {
  for (const [relative, entry] of Object.entries(pull.manifest.files)) {
    const why = presence(relative);
    // A skipped path is not gone: its record is kept for the next run. A listed one is recorded by pullFile.
    if (why === 'skipped') files[relative] = entry;
    if (why !== null || entry.adopted === true) continue;
    const place = await placeOf(pull.target, relative).catch(() => null);
    if (place === null) continue;
    if (await removeIfUnchanged(place, entry.sha256)) pull.report.removed.push(relative);
    else {
      pull.report.keptLocal.push(relative);
      files[relative] = entry;
    }
  }
}

/** An incomplete listing: every earlier record that was not pulled again is kept, nothing is removed. */
function keepUnlisted(pull: Pull, files: Files): void {
  for (const [relative, entry] of Object.entries(pull.manifest.files)) files[relative] ??= entry;
}

/** Every string of the report as it may be printed: credential values redacted. */
function redacted(report: ArtPullReport, redact: (text: string) => string): ArtPullReport {
  const failed = report.failed.map((f) => ({ path: redact(f.path), code: f.code, message: redact(f.message) }));
  const skipped = report.skipped.map((s) => ({ path: redact(s.path), reason: s.reason }));
  return {
    ...report,
    target: redact(report.target),
    downloaded: report.downloaded.map(redact),
    removed: report.removed.map(redact),
    keptLocal: report.keptLocal.map(redact),
    skipped,
    failed,
  };
}

async function runPull(pull: Pull): Promise<void> {
  const listing = await pull.list();
  pull.report.listed = listing.files.length;
  pull.report.skipped = listing.skipped;
  // Nothing to mirror and nothing mirrored before (a source without art keys): no folder, no record.
  if (listing.files.length === 0 && Object.keys(pull.manifest.files).length === 0) return;
  const files: Record<string, ManifestEntry> = {};
  for (const file of listing.files) await pullFile(pull, file, files);
  if (listing.incomplete === true) keepUnlisted(pull, files);
  else {
    const presence = presenceOf(
      listing.files.map((f) => f.path),
      listing.skipped.map((s) => s.path),
    );
    await removeGone(pull, presence, files);
  }
  await writeArtManifest(pull.target, { ...pull.manifest, files });
}

/** The source's own art manifest in the working copy, or null when there is none (any other failure is thrown). */
async function ownManifestOf(root: string, manifest: string): Promise<Uint8Array | null> {
  const place = await placeOf(root, manifest);
  try {
    return new Uint8Array(await readFile(place));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new ArtPullError('ART_PULL_MANIFEST', `${manifest} in ${root} cannot be read`);
  }
}

/** One mirror into `target`: its record read, the listing pulled, the record written. */
async function mirror(
  base: Omit<Pull, 'target' | 'manifest' | 'report' | 'list'>,
  target: string,
  list: () => Promise<Listing>,
  source: string,
) {
  await assertTargetFolder(target);
  const manifest = await readArtManifest(target, base.tree.folderId);
  const report = emptyReport(source, base.tree.folderId, target);
  await runPull({ ...base, target, manifest, report, list });
  return report;
}

/**
 * Mirrors the Drive art folder of `sourceId` (see the module comment): its paths into `<root>/<prefix>/`, and
 * every variant of every art key of its manifests into `<root>/_art/`, where the engine resolves `art:<key>`.
 */
export async function pullArt(site: Site, sourceId: string, options: ArtPullOptions): Promise<ArtPullResult> {
  const secrets = new SecretSet();
  const tree = await openTree(site, sourceId, options, secrets);
  const root = options.root ?? path.resolve('.');
  const controller = new AbortController();
  const onAbort = (): void => controller.abort();
  options.signal?.addEventListener('abort', onAbort, { once: true });
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const op = operationOf(options, secrets, controller.signal, Date.now() + timeoutMs);
  const base = { tree, op };
  try {
    const paths = await mirror(base, options.to ?? path.join(root, tree.prefix), () => tree.list(op), sourceId);
    const own = await ownManifestOf(root, tree.manifest);
    const listKeys = () => tree.listKeys(op, own, options.countries ?? null);
    const keys = await mirror(base, path.join(root, ART_FOLDER), listKeys, sourceId);
    return { ...redacted(paths, secrets.redact), keys: redacted(keys, secrets.redact) };
  } catch (error) {
    throw asPullError(error, secrets.redact);
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', onAbort);
  }
}

export { MANIFEST_FILE };
