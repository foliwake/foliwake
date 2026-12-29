// Files that a backup or a restore makes as root belong to whoever owns the folder they are in: the server in its
// container (the image's user), and the operator whose folder is mounted, could not use them otherwise.
import { existsSync, lchownSync, lstatSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';

const isRoot = (): boolean => typeof process.getuid === 'function' && process.getuid() === 0;

/** Gives `root` and all below it to the owner of `like`; without the rights of root nothing is changed. */
export function giveToOwnerOf(like: string, root: string): void {
  if (!isRoot() || !existsSync(like)) return;
  const { uid, gid } = statSync(like);
  lchownSync(root, uid, gid);
  if (!lstatSync(root).isDirectory()) return;
  const pending = [root];
  for (let dir = pending.pop(); dir !== undefined; dir = pending.pop()) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      lchownSync(full, uid, gid);
      if (entry.isDirectory()) pending.push(full);
    }
  }
}
