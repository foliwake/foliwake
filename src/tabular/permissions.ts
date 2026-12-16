// A file that is replaced keeps who may read it. The new file gets the owner, the group and the permission bits of the
// old one, as far as this process may set them; where it may not, nobody gets more than before.
import fs from 'node:fs/promises';

interface Access {
  uid: number;
  gid: number;
  mode: number;
}

/** What is at `file`, or null when nothing is. Any other failure is the caller's: it might hide a private file. */
async function statusOf(file: string) {
  try {
    return await fs.lstat(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

async function tryOwner(file: string, uid: number, gid: number): Promise<boolean> {
  try {
    await fs.chown(file, uid, gid);
    return true;
  } catch {
    return false;
  }
}

/** Gives `file` the owner and the group of `before`, or the group alone; whether it has that group now. */
async function keepGroup(file: string, before: Access): Promise<boolean> {
  const now = await fs.stat(file);
  if (now.uid !== before.uid && (await tryOwner(file, before.uid, before.gid))) return true;
  return now.gid === before.gid || tryOwner(file, now.uid, before.gid);
}

/** The bits for another group than before: it may do no more than everybody. */
const forStrangers = (mode: number): number => mode & (0o707 | ((mode & 0o007) << 3));

/** Prepares `file` to take the place of `replaced`. A new file, with nothing to replace, stays as it is. */
export async function keepPermissions(file: string, replaced: string): Promise<void> {
  const before = await statusOf(replaced);
  if (before === null || !before.isFile()) return;
  const mode = before.mode & 0o777;
  // Closed first: in between, the old group must not read with the new bits, nor the new group with the old ones.
  await fs.chmod(file, 0o600);
  await fs.chmod(file, (await keepGroup(file, before)) ? mode : forStrangers(mode));
}
