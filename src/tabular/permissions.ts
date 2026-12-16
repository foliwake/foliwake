// A file that is replaced keeps who may read and write it: the new file gets its owner, its group and its permission
// bits. Where the owner or the group cannot be given, nothing is replaced: the same bits would mean other people.
import type { Stats } from 'node:fs';
import fs from 'node:fs/promises';

const NOT_REPLACED = 'OUTPUT_NOT_REPLACED';

/** What is at `file`, or null when nothing is. Any other failure is the caller's: it might hide a private file. */
async function statusOf(file: string): Promise<Stats | null> {
  try {
    return await fs.lstat(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function notReplaced(file: string, cause: unknown): Error {
  const message =
    `${file} belongs to another user or group, and the new file cannot be given to them. Nothing was replaced: ` +
    'write to another name, or remove the old file first.';
  return Object.assign(new Error(message, { cause }), { code: NOT_REPLACED });
}

/** Prepares `file` to take the place of `replaced`. A new file, with nothing to replace, stays as it is. */
export async function keepPermissions(file: string, replaced: string): Promise<void> {
  const before = await statusOf(replaced);
  if (before === null || !before.isFile()) return;
  const now = await fs.stat(file);
  if (now.uid !== before.uid || now.gid !== before.gid) {
    await fs.chown(file, before.uid, before.gid).catch((error: unknown) => {
      throw notReplaced(replaced, error);
    });
  }
  // After the owner: a change of owner may clear bits.
  await fs.chmod(file, before.mode & 0o777);
}
