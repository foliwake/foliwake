// Git's own cleaning (`git gc`) of a site's code checkout, bounded in time and memory: packs become one, what is
// stored twice is stored once, and what no ref reaches goes. The caller holds the checkout's lock
// (src/core/code/checkout.ts), so nothing of Foliwake fetches into the checkout or reads it meanwhile.
//
// `git gc` and not a bare `git repack -a -d`: gc keeps what no ref reaches for two weeks, so it cannot take a commit
// from a Git command it knows nothing of (a person's own, in a checkout on their computer). It writes the new pack
// whole before it deletes an old one, so a stopped cleaning loses nothing. The settings of the checkout and of
// its user apply, as in any `git gc --auto`: `gc.auto=0` turns the cleaning off.
import { spawn } from 'node:child_process';
import { readdir, realpath, rm, stat } from 'node:fs/promises';
import path from 'node:path';

import { gitEnv } from '../shared/git-env.js';
import { runGit } from './git-fetch.js';

/** More packs than this are made one. A fetch adds one pack. */
const MAX_PACKS = 5;
const CLEAN_TIMEOUT_MS = 60_000;
/** How long Git has to remove its temporary files before it is killed. */
const KILL_AFTER_MS = 5_000;
/** A temporary pack this old belongs to no running command. */
const LEFTOVER_AFTER_MS = 60 * 60 * 1000;
const LEFTOVER = /^(tmp_|\.tmp-)/;

const SETTINGS = [
  'gc.autoDetach=false',
  `gc.autoPackLimit=${MAX_PACKS}`,
  // The refs stay as they are: a cleaning killed there would leave a lock that stops every later change of a ref.
  'gc.packRefs=false',
  'pack.threads=1',
  'pack.windowMemory=32m',
  'pack.deltaCacheSize=32m',
];

export interface CleanOptions {
  /** Stops the cleaning (the server ends). */
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface Cleaning {
  bytesBefore: number;
  bytesAfter: number;
}

export const packFolderOf = (codeRoot: string): string => path.join(codeRoot, '.git', 'objects', 'pack');

/** The files of the pack folder; none when the folder is no Git repository of its own. */
const packFiles = (codeRoot: string): Promise<string[]> => readdir(packFolderOf(codeRoot)).catch(() => []);

/** Whether the checkout has so many packs that a cleaning is worth it; a look at one folder. */
export async function needsCleaning(codeRoot: string): Promise<boolean> {
  const packs = (await packFiles(codeRoot)).filter((name) => name.endsWith('.pack'));
  return packs.length > MAX_PACKS;
}

async function packBytes(codeRoot: string): Promise<number> {
  let bytes = 0;
  for (const name of await packFiles(codeRoot)) {
    const file = await stat(path.join(packFolderOf(codeRoot), name)).catch(() => null);
    bytes += file?.size ?? 0;
  }
  return bytes;
}

/** Temporary packs of a cleaning or a fetch that was killed. Git itself leaves them for two weeks. */
async function removeLeftovers(codeRoot: string): Promise<void> {
  for (const name of (await packFiles(codeRoot)).filter((file) => LEFTOVER.test(file))) {
    const file = path.join(packFolderOf(codeRoot), name);
    const info = await stat(file).catch(() => null);
    if (info !== null && Date.now() - info.mtimeMs > LEFTOVER_AFTER_MS) await rm(file, { force: true });
  }
}

/** Ends Git and the commands it started: they are one process group. */
function endGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  if (pid === undefined) return;
  try {
    process.kill(-pid, signal);
  } catch {
    // The group has ended already.
  }
}

/** `git gc --auto` to its end, or to the end of its time; rejects with the reason when it did not finish. */
function collect(codeRoot: string, stop: AbortSignal): Promise<void> {
  const args = [...SETTINGS.flatMap((setting) => ['-c', setting]), 'gc', '--auto', '--cruft', '--quiet'];
  return new Promise((resolve, reject) => {
    const child = spawn('git', args, {
      cwd: codeRoot,
      env: gitEnv(codeRoot),
      detached: true,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let said = '';
    let killer: NodeJS.Timeout | undefined;
    const end = () => {
      endGroup(child.pid, 'SIGTERM');
      killer = setTimeout(() => endGroup(child.pid, 'SIGKILL'), KILL_AFTER_MS);
    };
    const settle = (error: Error | null) => {
      clearTimeout(killer);
      stop.removeEventListener('abort', end);
      if (error === null) resolve();
      else reject(error);
    };
    child.stderr.on('data', (piece: Buffer) => {
      said = (said + piece.toString('utf8')).slice(0, 2000);
    });
    child.once('error', settle);
    child.once('close', (code) => {
      if (stop.aborted) return settle(new Error('it was stopped before it was done'));
      settle(code === 0 ? null : new Error(said.trim().split('\n')[0] || `git gc ended with ${code}`));
    });
    if (stop.aborted) end();
    else stop.addEventListener('abort', end, { once: true });
  });
}

/** Whether `gc.auto` of the checkout, its user or the computer says that Git shall not clean by itself. */
async function isTurnedOff(codeRoot: string): Promise<boolean> {
  const set = await runGit(codeRoot, ['config', '--type=int', '--get', 'gc.auto'], { extra: {} });
  return set.code === 0 && Number(set.stdout) <= 0;
}

/** Refuses a folder whose repository is not its own `.git`: a damaged one, or one that leads somewhere else. */
async function refuseOtherRepository(codeRoot: string): Promise<void> {
  const args = ['rev-parse', '--path-format=absolute', '--git-common-dir'];
  const found = await runGit(codeRoot, args, { extra: {} });
  const own = await realpath(path.join(codeRoot, '.git')).catch(() => null);
  const used = found.code === 0 ? await realpath(found.stdout.trim()).catch(() => null) : null;
  if (own === null || used !== own) throw new Error('the folder is not a whole Git checkout of its own');
}

/** Cleans the checkout; answers the size of its packs before and after, or null when its cleaning is turned off. */
export async function cleanCheckout(codeRoot: string, options: CleanOptions = {}): Promise<Cleaning | null> {
  await refuseOtherRepository(codeRoot);
  if (await isTurnedOff(codeRoot)) return null;
  const { signal, timeoutMs = CLEAN_TIMEOUT_MS } = options;
  const late = AbortSignal.timeout(timeoutMs);
  const bytesBefore = await packBytes(codeRoot);
  await removeLeftovers(codeRoot);
  await collect(codeRoot, signal ? AbortSignal.any([signal, late]) : late);
  return { bytesBefore, bytesAfter: await packBytes(codeRoot) };
}
