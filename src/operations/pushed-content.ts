// The server side of `sources.push`: the pages a
// CLI pushed, kept beside the `cli-push` source's root as immutable, content-addressed
// versions (`c-<digest of the files>`), the root a link to the current one. A version is
// written whole under a temporary name and renamed into place, and never written again;
// a push makes it current by replacing the link (one rename). A sync reads the version
// the link names when it starts; core lets no other push replace the link while a sync
// of the source is unfinished, and prunes only then (src/core/sources/push.ts).
import { randomBytes } from 'node:crypto';
import { mkdir, readdir, readlink, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

export interface PushedFile {
  /** Source-relative, `/`-separated, checked by core's schema. */
  path: string;
  bytes: Buffer;
}

const exists = (file: string): Promise<boolean> => stat(file).then(() => true, () => false);

/** Writes the push as version `c-<digest>` (unless it exists, being the same files) and makes it current. */
export async function storePush(root: string, files: readonly PushedFile[], digest: string): Promise<void> {
  const base = path.dirname(root);
  await mkdir(base, { recursive: true });
  const version = `c-${digest}`;
  const dir = path.join(base, version);
  if (!(await exists(dir))) {
    const temp = path.join(base, `.tmp-${randomBytes(6).toString('hex')}`);
    await mkdir(temp);
    try {
      for (const file of files) {
        const target = path.join(temp, ...file.path.split('/'));
        if (!target.startsWith(`${temp}${path.sep}`)) throw new Error(`refusing ${file.path}`);
        await mkdir(path.dirname(target), { recursive: true });
        await writeFile(target, file.bytes, { flag: 'wx' });
      }
      await rename(temp, dir).catch(async (error: NodeJS.ErrnoException) => {
        if (!(await exists(dir))) throw error; // another writer of the same files came first: theirs is ours
      });
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  }
  const link = path.join(base, `.current-${randomBytes(4).toString('hex')}`);
  await symlink(version, link);
  await rename(link, root);
}

/** Removes every version but the current one, and leftovers of interrupted writes. Only while no sync reads one. */
export async function prunePushes(root: string): Promise<void> {
  const base = path.dirname(root);
  const current = await readlink(root).catch(() => null);
  for (const name of await readdir(base).catch(() => [] as string[])) {
    if ((name.startsWith('c-') || name.startsWith('v-') || name.startsWith('.tmp-') || name.startsWith('.current-')) && name !== current) await rm(path.join(base, name), { recursive: true, force: true });
  }
}
