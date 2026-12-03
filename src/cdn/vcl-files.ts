// The files of a rendered Varnish configuration: the VCL and each site's purge token (`pnpm cache:up`,
// src/cdn/cache-setup.ts, and `foliwake server` with a Varnish of its own, src/server/one-port/varnish-vcl.ts).
import { randomBytes } from 'node:crypto';
import { chmod, mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

// Purge tokens and the rendered VCL (which embeds every site's token) must
// not be readable by other local users. The VCL itself
// stays 0644 — varnishd in the container runs as uid 1000 and reads the bind
// mount with the host's owner and mode on Linux — so it is
// protected by its directory instead: the cache directories are 0700, and the
// file is replaced by rename, never rewritten in place. Token files are 0600.
async function privateDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);
}

export async function writeVcl(file: string, text: string, { protectDir }: { protectDir: boolean }): Promise<void> {
  const dir = path.dirname(file);
  if (protectDir) await privateDir(dir);
  else {
    await mkdir(dir, { recursive: true });
    if ((await stat(dir)).mode & 0o077) {
      console.warn(
        `Warning: ${dir} is accessible to other users; the VCL in it contains purge tokens. Use a directory only you can read (chmod 700).`,
      );
    }
  }
  const temp = path.join(dir, `.${path.basename(file)}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
  await writeFile(temp, text, { mode: 0o644 });
  await chmod(temp, 0o644);
  await rename(temp, file);
}

export async function purgeToken({ token, tokenFile }: { token: string | null; tokenFile: string }): Promise<string> {
  if (token) return token;
  const stored = await readFile(tokenFile, 'utf8')
    .then((t) => t.trim())
    .catch(() => null);
  await privateDir(path.dirname(tokenFile));
  if (stored) {
    await chmod(tokenFile, 0o600);
    return stored;
  }
  const generated = randomBytes(24).toString('hex');
  await writeFile(tokenFile, `${generated}\n`, { mode: 0o600 });
  await chmod(tokenFile, 0o600);
  return generated;
}
