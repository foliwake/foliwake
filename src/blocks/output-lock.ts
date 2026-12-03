// One `foliwake blocks render` at a time per output folder: the
// recovery of an interrupted swap and the installation of a new output run
// under an exclusive lock file next to the folder, `.<name>.lock`, created with
// O_EXCL and holding the owner's pid, host and a random token of this
// acquisition. A lock whose owner process is gone (same host, pid not running)
// is taken over; a live one refuses the run.
import { randomBytes } from 'node:crypto';
import { open, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export class OutputLocked extends Error {}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** The lock file of an output folder (its real path). */
export function lockFileOf(target: string): string {
  return path.join(path.dirname(target), `.${path.basename(target)}.lock`);
}

/**
 * Removes an abandoned lock whose content was `seen`. Two runs may find the same
 * abandoned lock: under a short guard file only one removes it, and only while it
 * still holds `seen` (never a live lock another run has just taken in its place).
 */
async function takeOver(file: string, seen: string): Promise<void> {
  const guard = `${file}.takeover`;
  try {
    await (await open(guard, 'wx')).close();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    throw new OutputLocked(`another \`foliwake blocks render\` is taking over the abandoned lock ${file}; run again in a moment, or delete ${guard} if no such process runs`);
  }
  try {
    if ((await readFile(file, 'utf8').catch(() => null)) === seen) await rm(file, { force: true });
    // else another run took the lock meanwhile; the next attempt finds its live lock
  } finally {
    await rm(guard, { force: true });
  }
}

/** Takes the lock of `target`; resolves to its release. Throws OutputLocked while another live run holds it. */
export interface LockHooks {
  /** Test seam: another run acts between the read of an abandoned lock and its takeover. */
  beforeTakeOver?: () => Promise<void>;
  /** Test seam: whether a pid runs (to simulate a pid that is reused). */
  alive?: (pid: number) => boolean;
}

export async function lockOutput(target: string, hooks: LockHooks = {}): Promise<() => Promise<void>> {
  const file = lockFileOf(target);
  // A random token per acquisition: a later lock of a reused pid on this host never has the same bytes.
  const mine = `${process.pid}\n${os.hostname()}\n${randomBytes(16).toString('hex')}\n`;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const handle = await open(file, 'wx');
      try {
        await handle.writeFile(mine);
      } finally {
        await handle.close();
      }
      return async () => {
        if ((await readFile(file, 'utf8').catch(() => null)) === mine) await rm(file, { force: true });
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    const seen = await readFile(file, 'utf8').catch(() => '');
    const [pidText = '', host = ''] = seen.split('\n');
    const pid = Number(pidText);
    const abandoned = host === os.hostname() && Number.isInteger(pid) && pid > 0 && !(hooks.alive ?? alive)(pid);
    if (!abandoned) {
      throw new OutputLocked(`another \`foliwake blocks render\` (pid ${pidText || '?'} on ${host || 'an unknown host'}) is writing ${target}; run again when it has finished, or delete ${file} if no such process runs`);
    }
    await hooks.beforeTakeOver?.();
    await takeOver(file, seen);
  }
  throw new OutputLocked(`could not take the lock ${file}`);
}
