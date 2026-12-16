// Which server, site and sign-in key the `asset` commands use (file-layer §6.3). The server and the key come from
// the open CLI's one resolver (@foliwake/cli): `--server`, then the folder's `.foliwake/connection.json`, then
// FOLIWAKE_SERVER, then the last `login`; the key is that server's own sign-in (FOLIWAKE_TOKEN only for
// FOLIWAKE_SERVER). The site: `--site`, else the folder's link. No key is read from anywhere else.
import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';

import { Flags } from '@oclif/core';

import type { UploadClientOptions } from '../files/upload/client-http.js';
import { UsageError } from './describe-error.js';

export const assetFlags = {
  server: Flags.string({ description: "the server (default: the folder's link, $FOLIWAKE_SERVER, the last login)" }),
  site: Flags.string({ description: "the site's id (default: the folder's link, .foliwake/connection.json)" }),
};

const NO_SERVER = 'Name a server: --server <url>, link this folder to a site, or `foliwake login` first.';
const NO_SITE = 'Name the site: --site <id>, or run this in a folder linked to a site (`foliwake site link <id>`).';
const NOT_SIGNED_IN = (origin: string) => `This computer is not signed in to ${origin}: run \`foliwake login\`.`;

/** The site of the folder's link (`.foliwake/connection.json`), or null. */
async function linkedSite(cwd: string): Promise<string | null> {
  const file = path.join(cwd, '.foliwake', 'connection.json');
  const text = await readFile(file, 'utf8').catch(() => null);
  if (text === null) return null;
  const parsed = JSON.parse(text) as { site?: unknown };
  return typeof parsed.site === 'string' && parsed.site !== '' ? parsed.site : null;
}

/**
 * The path a command uses for a file or folder named on its command line, and the only one: where it really is, from
 * the folder the command runs in. Refused when it is outside that folder.
 */
export async function assetPathOf(target: string): Promise<string> {
  const { FolderError, pathInProject } = await import('../files/local/folder.js');
  const cwd = process.cwd();
  const place = await pathInProject(target, cwd).catch((error: unknown) => {
    throw error instanceof FolderError ? new UsageError(error.message) : error;
  });
  return path.relative(await realpath(cwd), place) || '.';
}

/** The files API client options of this command line. */
export async function assetClientOf(
  flags: { server?: string | undefined; site?: string | undefined },
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): Promise<UploadClientOptions> {
  const { resolveTarget, tokenFor } = await import('@foliwake/cli');
  const target = resolveTarget({ server: flags.server }, env, cwd);
  if (target === null) throw new UsageError(NO_SERVER);
  const site = flags.site ?? (await linkedSite(cwd));
  if (site === null) throw new UsageError(NO_SITE);
  const token = tokenFor(target.origin, env);
  if (token === null) throw new UsageError(NOT_SIGNED_IN(target.origin));
  return { origin: target.origin, site, token };
}
