// The engine side of `sites.create`: the site's
// bucket, its checkout from the CLI's Git bundle, the creation record in its
// state folder, and undoing what one attempt made. Core calls these; their
// errors name paths and the bucket and are mapped to fixed texts by core.
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import { SITE_BINDING_KEY, checkBinding, readSiteBinding, readStateBinding } from '../sites/binding.js';
import type { CredentialedSite } from '../sites/config.js';
import { ProvisioningError } from '../sites/provisioning.js';
import { gitEnv } from '../shared/git-env.js';
import { originAddress, refuseSecretPart } from '../sites/repository.js';
import { bucketAdmin, bucketClient } from '../store/bucket-admin.js';
import { ensureBucket, isLocalStore, openStore, removeLocalBucket } from '../store/index.js';
import type { Store } from '../store/types.js';

const run = promisify(execFile);

/** `<stateDir>/creation.json`: which `sites.create` made this site, and how it ended. */
export interface CreationRecord {
  schema: 'site-creation/1';
  /** sha256 of the registered entry: a retry must ask for the same one. */
  entry: string;
  /** `registered`: written before the configuration names the site; the work sets the others. */
  state: 'registered' | 'running' | 'failed' | 'done';
  operation: string | null;
  /** A bucket that this site's attempts made exists now: a failed attempt may remove it, and then notes false. */
  bucketCreated: boolean;
  /** The token of the registration that wrote a `registered` mark: only it may take the mark back. */
  claim?: string;
  at: string;
}

export const sha256 = (bytes: Uint8Array | string): string => createHash('sha256').update(bytes).digest('hex');
export const entryHash = (entry: unknown): string => sha256(JSON.stringify(entry));

const creationFile = (stateDir: string): string => path.join(stateDir, 'creation.json');
/** What writeCreation leaves when it is stopped between its two steps: never read, and nobody else's. */
const STOPPED_WRITE = /^creation\.json\.[0-9a-f]{8}\.tmp$/;
export const bundleFile = (stateDir: string, hash: string): string => path.join(stateDir, 'creation', `${hash}.bundle`);

export async function readCreation(stateDir: string): Promise<CreationRecord | null> {
  try {
    const record = JSON.parse(await readFile(creationFile(stateDir), 'utf8')) as CreationRecord;
    return record.schema === 'site-creation/1' ? record : null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/** Writes the record (a temporary file and a rename: never half a record); `bucketCreated` stays unless given. */
export async function writeCreation(stateDir: string, record: Omit<CreationRecord, 'schema' | 'at' | 'bucketCreated'> & { bucketCreated?: boolean }): Promise<void> {
  await mkdir(stateDir, { recursive: true });
  const bucketCreated = record.bucketCreated ?? (await readCreation(stateDir))?.bucketCreated === true;
  const temp = `${creationFile(stateDir)}.${randomBytes(4).toString('hex')}.tmp`;
  await writeFile(temp, `${JSON.stringify({ schema: 'site-creation/1', ...record, bucketCreated, at: new Date().toISOString() }, null, 2)}\n`);
  await rename(temp, creationFile(stateDir));
}

/** The bundles of earlier attempts: removed when an attempt ends and before a new one keeps its own. */
export const clearBundles = (stateDir: string): Promise<void> => rm(path.join(stateDir, 'creation'), { recursive: true, force: true });

/**
 * The new site's folders, before the configuration names it: the checkout must be absent or empty, the
 * state folder too, or hold only the mark of an earlier attempt for the same entry that stopped before
 * the configuration was written (also in the middle of writing the mark). Then the mark (`registered`).
 */
export async function claimFolders({ stateDir, codeRoot }: { stateDir: string; codeRoot: string }, entry: string): Promise<string> {
  const list = (dir: string) => readdir(dir).catch((error: NodeJS.ErrnoException) => (error.code === 'ENOENT' ? [] : Promise.reject(error)));
  if ((await list(codeRoot)).length) throw new ProvisioningError('SITE_STATE_EXISTS', `${codeRoot} is not empty`);
  const names = await list(stateDir);
  const stopped = names.filter((name) => STOPPED_WRITE.test(name));
  const held = names.filter((name) => name !== 'creation' && name !== 'creation.lock' && !stopped.includes(name));
  const ours = held.length === 1 && held[0] === 'creation.json' && (await readCreation(stateDir))?.entry === entry;
  if (held.length && !ours) throw new ProvisioningError('SITE_STATE_EXISTS', `${stateDir} is not empty`);
  for (const name of stopped) await rm(path.join(stateDir, name), { force: true });
  const claim = randomBytes(16).toString('hex');
  await writeCreation(stateDir, { entry, state: 'registered', operation: null, claim });
  return claim;
}

/**
 * Undoes claimFolders() when its registration was refused: only the mark that claim wrote (its token,
 * still `registered`), and the folder if nothing else is in it. Another request's mark, bundles or
 * state are never touched.
 */
export async function releaseFolders({ stateDir }: { stateDir: string }, claim: string): Promise<void> {
  const record = await readCreation(stateDir).catch(() => null);
  if (!record || record.claim !== claim || record.state !== 'registered') return;
  await rm(path.join(stateDir, 'creation.json'), { force: true });
  if ((await readdir(stateDir).catch(() => ['?'])).length === 0) await rm(stateDir, { recursive: true, force: true });
}

/** Keeps a bundle under a name of the caller's (one operation's own file); written whole, then renamed. */
export async function keepBundleAs(stateDir: string, id: string, bytes: Buffer): Promise<void> {
  const file = bundleFile(stateDir, id);
  await mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${randomBytes(4).toString('hex')}.tmp`;
  await writeFile(temp, bytes);
  await rename(temp, file);
}

/** Keeps the CLI's bundle beside the state until the work has cloned it; named by its hash. */
export async function keepBundle(stateDir: string, bytes: Buffer): Promise<string> {
  const hash = sha256(bytes);
  await mkdir(path.dirname(bundleFile(stateDir, hash)), { recursive: true });
  await writeFile(bundleFile(stateDir, hash), bytes);
  return hash;
}

/**
 * The site's bucket: created when allowed and missing; refused when it holds a Foliwake site.
 * Answers whether this call created it.
 */
export async function prepareBucket(site: CredentialedSite, { create }: { create: boolean }): Promise<boolean> {
  const store = openStore(site.store);
  let created = false;
  try {
    await ensureBucket(store, { create: false });
  } catch (error) {
    if ((error as { kind?: string }).kind !== 'missing_bucket') throw error;
    if (!create) throw new ProvisioningError('STORAGE_BUCKET_MISSING', `bucket ${site.store.bucket} does not exist and provisioning.storage.createBucket is false`);
    created = (await ensureBucket(store, { create: true })).created;
  }
  if (!created) {
    // A binding of this very site without a live release is an earlier attempt's: it may go on.
    if ((await store.get('refs/live.json')).status === 'ok') throw new ProvisioningError('STORAGE_BUCKET_OCCUPIED', `bucket ${site.store.bucket} already holds refs/live.json`);
    const binding = await readSiteBinding(store);
    if (binding && binding.site !== site.id) throw new ProvisioningError('STORAGE_BUCKET_OCCUPIED', `bucket ${site.store.bucket} is bound to ${binding.site}`);
  }
  return created;
}

/** Deletes every object of a bucket THIS creation made, then the bucket. Never called for another bucket. */
export async function removeCreatedBucket(site: CredentialedSite): Promise<void> {
  const local = openStore(site.store);
  if (isLocalStore(local)) return removeLocalBucket(local); // a folder of the filesystem store (src/store/open.ts)
  const admin = bucketAdmin(site.store);
  for await (const page of admin.list()) await admin.remove(page.map((item) => item.key));
  const { client, base } = bucketClient(site.store);
  await (await fetch(await client.sign(base, { method: 'DELETE' }))).arrayBuffer();
}

// Uploaded Git content runs no code of anyone's: no system or global configuration, no hooks,
// no filters (LFS smudge included), no prompts. Everything happens in folders of this module.
function isolatedGitEnv(home: string): NodeJS.ProcessEnv {
  return { PATH: process.env.PATH, HOME: home, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: os.devNull, GIT_ATTR_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', GIT_LFS_SKIP_SMUDGE: '1', GIT_ASKPASS: '', SSH_ASKPASS: '', LANG: 'C', LC_ALL: 'C' };
}
const GIT_SAFE = ['-c', `core.hooksPath=${os.devNull}`, '-c', 'core.fsmonitor=false', '-c', 'protocol.allow=never', '-c', 'protocol.file.allow=always', '-c', 'advice.detachedHead=false', '-c', 'filter.lfs.smudge=', '-c', 'filter.lfs.process=', '-c', 'filter.lfs.required=false', '-c', 'transfer.fsckObjects=true'];
/**
 * Git under the operating system's limits where it has them (Linux in the image): at most 1 GiB of
 * address space and no file larger than 64 MiB; and 60 s per call everywhere. A limit the OS does not
 * offer (macOS has no `ulimit -v`) is skipped, never an error.
 */
const LIMITED = 'ulimit -v 1048576 2>/dev/null; ulimit -f 131072 2>/dev/null; exec git "$@"';
async function git(home: string, args: string[], cwd?: string, input?: Buffer): Promise<string> {
  const env = { ...isolatedGitEnv(home), GIT_CEILING_DIRECTORIES: gitEnv(cwd ?? home).GIT_CEILING_DIRECTORIES };
  const limits = { ...(cwd ? { cwd } : {}), env, timeout: 60_000, maxBuffer: 64 << 20 };
  const child = run('/bin/sh', ['-c', LIMITED, 'git', ...GIT_SAFE, ...args], limits);
  if (input) child.child.stdin?.end(input);
  return (await child).stdout.trim();
}

/** The bundle as Git would read it: its header (refs, prerequisites) and its pack, read by us before any Git. */
export function readBundle(bytes: Buffer): { refs: Map<string, string>; pack: Buffer; objects: number } | string {
  const end = bytes.indexOf('\n\n');
  if (end < 0) return 'no bundle header';
  const lines = bytes.subarray(0, end).toString('utf8').split('\n');
  if (lines[0] !== '# v2 git bundle' && lines[0] !== '# v3 git bundle') return 'not a v2 or v3 Git bundle';
  const refs = new Map<string, string>();
  for (const line of lines.slice(1)) {
    if (line.startsWith('@')) {
      if (line !== '@object-format=sha1') return 'only SHA-1 bundles without other capabilities are accepted';
      continue;
    }
    if (line.startsWith('-')) return 'the bundle needs commits it does not hold (a full history is needed)';
    const match = /^([0-9a-f]{40}) (\S{1,255})$/.exec(line);
    if (!match) return 'a malformed bundle header';
    refs.set(match[2], match[1]);
  }
  const pack = bytes.subarray(end + 2);
  if (pack.length < 32 || pack.subarray(0, 4).toString('latin1') !== 'PACK' || ![2, 3].includes(pack.readUInt32BE(4))) return 'no pack in the bundle';
  return { refs, pack, objects: pack.readUInt32BE(8) };
}

/** Abandoned staging folders of this checkout (an attempt whose process died between staging and rename). */
export async function sweepStaging(codeRoot: string): Promise<void> {
  const parent = path.dirname(codeRoot);
  const prefix = `${path.basename(codeRoot)}.staging-`;
  for (const name of await readdir(parent).catch(() => [] as string[])) if (name.startsWith(prefix)) await rm(path.join(parent, name), { recursive: true, force: true });
}

/** What uploaded code may expand to (D: a 512 KiB bundle must not become gigabytes on the server). */
/** A pack larger than the request could carry is refused by index-pack itself. */
const MAX_PACK_BYTES = 1024 * 1024;

export const CHECKOUT_LIMITS = { files: 20_000, objects: 100_000, fileBytes: 32 * 1024 * 1024, totalBytes: 128 * 1024 * 1024 };

const exists = (file: string): Promise<boolean> => stat(file).then(() => true, () => false);

/**
 * The problems of the commit's tree: a symbolic link leaving the checkout (or absolute), too many
 * files, a file or all files too large. Read from the objects, before anything is written out.
 */
async function treeProblems(home: string, repo: string, commit: string): Promise<string | null> {
  const listing = await git(home, ['ls-tree', '-r', '-z', '--full-tree', '--long', commit], repo);
  const entries = listing.split('\0').filter(Boolean).map((line) => {
    const tab = line.indexOf('\t');
    const [mode, type, sha, size] = line.slice(0, tab).split(/\s+/);
    return { mode, type, sha, size: Number(size), file: line.slice(tab + 1) };
  });
  if (entries.length > CHECKOUT_LIMITS.files) return `${entries.length} files (at most ${CHECKOUT_LIMITS.files})`;
  let total = 0;
  for (const entry of entries) {
    if (entry.type === 'blob') {
      if (entry.size > CHECKOUT_LIMITS.fileBytes) return `${entry.file} has ${entry.size} bytes`;
      total += entry.size;
    }
    if (entry.mode === '120000') {
      // Only links down from their own folder: no absolute target and no `..`. Lexical checks of `..`
      // are fooled by a link through another link (`a -> ..`, then `b -> a/../x`); links that only go
      // down cannot leave the project, however they chain.
      const target = await git(home, ['cat-file', 'blob', entry.sha], repo);
      if (target === '' || path.posix.isAbsolute(target) || target.includes('\\') || target.includes('\0') || target.split('/').includes('..')) return `the symbolic link ${entry.file} does not stay inside its folder`;
    }
  }
  return total > CHECKOUT_LIMITS.totalBytes ? `${total} bytes of files (at most ${CHECKOUT_LIMITS.totalBytes})` : null;
}

/** Every object of the fetched pack, by its expanded size (read from headers, not expanded). */
async function objectProblems(home: string, repo: string): Promise<string | null> {
  const sizes = (await git(home, ['cat-file', '--batch-all-objects', '--batch-check=%(objectsize)'], repo)).split('\n').filter(Boolean).map(Number);
  if (sizes.length > CHECKOUT_LIMITS.objects) return `${sizes.length} objects (at most ${CHECKOUT_LIMITS.objects})`;
  const total = sizes.reduce((a, b) => a + b, 0);
  return total > CHECKOUT_LIMITS.totalBytes * 4 ? `${total} bytes of objects` : null;
}

/**
 * The site's checkout: `main` at `commit` from the bundle, `origin` the site's repository (none without
 * one). The bundle is verified and its objects measured in an isolated repository; the commit's tree
 * is checked (no symbolic link out of the project, size limits) before a file is written; the files are
 * checked out into a staging folder that replaces the checkout only when complete. A checkout already
 * at that commit is kept. Answers whether this call made it.
 */
export async function checkoutFromBundle({ codeRoot, bundle, commit, repository }: { codeRoot: string; bundle: string; commit: string; repository: string | null }): Promise<boolean> {
  refuseSecretPart(repository);
  const scratch = await mkdtemp(path.join(path.dirname(bundle), 'checkout-'));
  const home = path.join(scratch, 'home');
  const repo = path.join(scratch, 'objects.git');
  const staging = `${codeRoot}.staging-${randomBytes(4).toString('hex')}`;
  try {
    await mkdir(home);
    if (await exists(path.join(codeRoot, '.git'))) {
      const head = await git(home, ['rev-parse', 'HEAD'], codeRoot).catch(() => null);
      if (head === commit) return false;
    }
    // Read by us first: header, prerequisites, refs, pack size and object count, before Git sees a byte.
    const read = readBundle(await readFile(bundle));
    if (typeof read === 'string') throw new ProvisioningError('CODE_BUNDLE_INVALID', read);
    if (read.objects > CHECKOUT_LIMITS.objects) throw new ProvisioningError('CODE_BUNDLE_REFUSED', `${read.objects} objects (at most ${CHECKOUT_LIMITS.objects})`);
    if (![...read.refs.values()].includes(commit)) throw new ProvisioningError('CODE_BUNDLE_INVALID', 'the bundle does not name the commit');
    await sweepStaging(codeRoot);
    await git(home, ['init', '--quiet', '--bare', repo]);
    try {
      // index-pack on the pack alone: strict object checks, a bound on its input; no fetch, no transport.
      await git(home, ['index-pack', '--stdin', '--strict', `--max-input-size=${MAX_PACK_BYTES}`], repo, read.pack);
      await git(home, ['update-ref', 'refs/bundle/head', commit], repo);
      await git(home, ['cat-file', '-e', `${commit}^{commit}`], repo);
      await git(home, ['rev-list', '--objects', '--quiet', commit], repo); // the whole history is there
    } catch {
      throw new ProvisioningError('CODE_BUNDLE_INVALID', 'the bundle pack is not valid or does not hold the named commit and its history');
    }
    const problem = (await objectProblems(home, repo)) ?? (await treeProblems(home, repo, commit));
    if (problem) throw new ProvisioningError('CODE_BUNDLE_REFUSED', problem);
    await mkdir(path.dirname(codeRoot), { recursive: true });
    await git(home, ['clone', '--quiet', '--no-checkout', '--no-hardlinks', repo, staging]);
    await git(home, ['checkout', '--quiet', '-B', 'main', commit], staging);
    if (repository) await git(home, ['remote', 'set-url', 'origin', originAddress(repository)], staging);
    else await git(home, ['remote', 'remove', 'origin'], staging);
    await rm(codeRoot, { recursive: true, force: true });
    await rename(staging, codeRoot);
    return true;
  } finally {
    await rm(staging, { recursive: true, force: true });
    await rm(scratch, { recursive: true, force: true });
  }
}

/**
 * The bucket of an attempt that brings code, bound at once and before anything else goes in: from here on the
 * binding says whose bucket it is. A site created without code is bound by its first release, as ever.
 * `noted`: an earlier attempt noted a bucket of its own; that counts only while the binding is still this state's.
 * Answers whether a bucket that this site's attempts made is there now.
 */
export async function takeBucket(
  site: CredentialedSite,
  { create, bind, noted }: { create: boolean; bind: boolean; noted: boolean },
): Promise<boolean> {
  const created = await prepareBucket(site, { create });
  const store = openStore(site.store);
  const own = created || (noted && (await bucketOwner(site, store)) === 'this-state');
  if (bind) await checkBinding({ store, site, intent: 'init' });
  return own;
}

/** Null for a bucket that does not exist; any other failure of a read stays one. */
function noBucket(error: unknown): null {
  if ((error as { kind?: string }).kind === 'missing_bucket') return null;
  throw error;
}

type BucketOwner = 'this-state' | 'another' | 'nobody';

/**
 * Whose the bucket is now, whatever the kind of storage: this state's when its binding names this site and
 * storage and carries the moment of this state's own binding (checkBinding writes them so). Another
 * installation can use the same site and bucket names; its state was bound at another moment.
 */
async function bucketOwner(site: CredentialedSite, store: Pick<Store, 'get'>): Promise<BucketOwner> {
  const inBucket = await readSiteBinding(store).catch(() => 'unreadable' as const);
  if (inBucket === null) return 'nobody';
  if (inBucket === 'unreadable') return 'another';
  const ofState = await readStateBinding(site.stateDir).catch(() => null);
  const same = ofState !== null && inBucket.created_at === ofState.created_at;
  return same && inBucket.site === site.id && inBucket.storage_target === site.storageTarget ? 'this-state' : 'another';
}

/**
 * What one failed attempt undoes, outside the site's state folder: a bucket this site's attempts made, or the
 * binding written into a bucket of the operator, and its checkout. Nothing of a bucket is removed unless its
 * binding is this state's (bucketOwner), and nothing of a site that is live. Answers whether a bucket that
 * these attempts made is still there, for the mark.
 *
 * The state folder stays the site's own, with the registration, the operation row, what the publisher recorded
 * of the attempt and the binding of that state. The publisher takes a state without a binding that holds such
 * records for another installation's, and would refuse the next attempt. With the binding the same request
 * goes on: it finds no bucket or an empty one, and binds it again.
 */
export async function undoCreation(
  site: CredentialedSite,
  { bucketCreated, checkoutMade }: { bucketCreated: boolean; checkoutMade: boolean },
): Promise<boolean> {
  const store = openStore(site.store);
  const live = await store.get('refs/live.json').catch(noBucket);
  // Never undo a site that has a live release, whoever made it.
  if (live?.status === 'ok') return bucketCreated;
  const owner = live ? await bucketOwner(site, store) : 'nobody';
  if (owner === 'this-state') await removeOwn(site, store, bucketCreated);
  if (checkoutMade) await rm(site.codeRoot, { recursive: true, force: true });
  // A bucket without a binding (an attempt stopped between making and binding it) is kept for the next attempt.
  return bucketCreated && live !== null && owner === 'nobody';
}

/** A bucket these attempts made goes whole. In a bucket of the operator only the binding goes, where it can. */
async function removeOwn(site: CredentialedSite, store: Store, bucketCreated: boolean): Promise<void> {
  if (bucketCreated) return removeCreatedBucket(site);
  // A local folder has no delete. Its binding stays, and the next attempt of this state accepts it.
  if (!isLocalStore(store)) await bucketAdmin(site.store).remove([SITE_BINDING_KEY]);
}

/**
 * No live release in the site's bucket (or no bucket yet): the first `code prepare` makes release 1.
 * Only `refs/live.json` decides: a first attempt that failed after writing the bindings is tried again;
 * a binding of another site is refused by the binding check of release 1.
 */
export async function isFreshSite(site: CredentialedSite): Promise<boolean> {
  return !(await hasLive(site));
}

/** Whether the site's bucket has `refs/live.json` (false: no bucket either). */
export async function hasLive(site: CredentialedSite): Promise<boolean> {
  const store = openStore(site.store);
  try {
    await ensureBucket(store, { create: false });
  } catch (error) {
    if ((error as { kind?: string }).kind === 'missing_bucket') return false;
    throw error;
  }
  return (await store.get('refs/live.json')).status === 'ok';
}
