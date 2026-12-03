// The server's signing secret: `FOLIWAKE_AUTH_SECRET`, else `<auth dir>/secret` (0600), made once.
//
// The file appears complete or not at all: the secret is written to a temporary file of this call,
// fsynced, then hard-linked to its name, which fails when the name exists. Of several processes
// starting at once, exactly one link wins and every other reads the winner's secret; an interrupted
// start leaves only a temporary file, never a truncated secret. A secret shorter than 32 characters
// (in the environment or the file) is refused.
import { randomBytes } from 'node:crypto';
import { chmodSync, closeSync, existsSync, fsyncSync, linkSync, openSync, readFileSync, rmSync, writeSync } from 'node:fs';
import path from 'node:path';

import { setting } from '@foliwake/release-formats/brand';

export const MIN_SECRET_LENGTH = 32;

export class SecretFileError extends Error {}

function readSecret(file: string): string {
  const secret = readFileSync(file, 'utf8').trim();
  chmodSync(file, 0o600);
  if (secret.length < MIN_SECRET_LENGTH) throw new SecretFileError(`The authentication secret in ${file} is shorter than ${MIN_SECRET_LENGTH} characters.`);
  return secret;
}

/** The secret of the auth directory `dir`, made there when neither the environment nor the file has one. */
export function authSecret(dir: string, env: NodeJS.ProcessEnv = process.env): string {
  const configured = setting('AUTH_SECRET', env);
  const file = path.join(dir, 'secret');
  // A secret file left from before the environment named one is still a secret: kept private.
  if (existsSync(file)) chmodSync(file, 0o600);
  if (configured !== undefined) {
    if (configured.length < MIN_SECRET_LENGTH) throw new SecretFileError(`FOLIWAKE_AUTH_SECRET must be at least ${MIN_SECRET_LENGTH} characters long.`);
    return configured;
  }
  if (existsSync(file)) return readSecret(file);
  const temp = path.join(dir, `.secret.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  const fd = openSync(temp, 'wx', 0o600);
  try {
    writeSync(fd, `${randomBytes(32).toString('base64url')}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    linkSync(temp, file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; // another start won: use its secret
  } finally {
    rmSync(temp, { force: true });
  }
  return readSecret(file);
}
