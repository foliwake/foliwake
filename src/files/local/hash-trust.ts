// Where the hash cache may trust a file's stat (file-layer §8.4, rule 1): a regular file on a local file system with
// stable inodes and fine timestamps. Two checks, both needed:
//   - the file system's type (statfs `f_type`) is on a short allow-list: Linux magic numbers are stable kernel
//     constants; on macOS only APFS (26, the number this engine was checked on, macOS 26; **[unconfirmed]** for
//     other releases). HFS+ (whole seconds), overlayfs (its backing storage is unknown), network mounts, FAT, exFAT,
//     Windows and anything unknown keep the cache off;
//   - the file's ctime has a part below the second: a file system that keeps whole seconds (ext2, ext3 with small
//     inodes share ext4's magic number) never gives one, so such a file is always read. A fine file system gives a
//     whole-second ctime once in a billion files; that file is read too.
import type { BigIntStats } from 'node:fs';
import { statfs } from 'node:fs/promises';

const NS_PER_S = 1_000_000_000n;

const LINUX_FILE_SYSTEMS: ReadonlySet<number> = new Set([
  0xef53, // ext4 (with ext2 and ext3, told apart by their timestamps)
  0x58465342, // xfs
  0x9123683e, // btrfs
  0x01021994, // tmpfs
  0x2fc12fc1, // zfs
  0xf2f52010, // f2fs
]);
const DARWIN_FILE_SYSTEMS: ReadonlySet<number> = new Set([26 /* apfs */]);

/** Whether a file system of this type, on this platform, is one the cache may trust. */
export function trustedFileSystem(platform: NodeJS.Platform, type: number): boolean {
  if (platform === 'linux') return LINUX_FILE_SYSTEMS.has(type);
  if (platform === 'darwin') return DARWIN_FILE_SYSTEMS.has(type);
  return false;
}

/** Whether the file's ctime has a part below the second (its file system keeps fine timestamps). */
export const hasFineTimestamps = (found: Pick<BigIntStats, 'ctimeNs'>): boolean => found.ctimeNs % NS_PER_S !== 0n;

/** Whether the hash cache may trust the stat of this file. */
export async function cacheableFile(file: string, found: Pick<BigIntStats, 'ctimeNs'>): Promise<boolean> {
  if (!hasFineTimestamps(found)) return false;
  const system = await statfs(file).catch(() => null);
  return system !== null && trustedFileSystem(process.platform, system.type);
}
