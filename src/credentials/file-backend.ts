// Credential values stored by `credentials.set`: `<dir>/<NAME>.json`, one file per name.
// The folder is 0700 and every file 0600; a file is written whole or not at all (publishFile:
// temporary file, fsync, rename). A record holds the value, when and by whom it was written, and
// the value's SHA-256, so a damaged file is refused instead of being sent as a credential.
// The folder is trusted local state: it does not defend against someone who can write it.
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';

import { type Env, setting } from '@foliwake/release-formats/brand';

import { publishFile } from '../shared/publish-file.js';
import { type CredentialBackend, CredentialStoreError } from './types.js';

const FILE_NAME = /^([A-Z_][A-Z0-9_]{0,127})\.json$/;
const PRIVATE_DIR = 0o700;

interface StoredRecord {
  value: string;
  updatedAt: string;
  by: string;
  sha256: string;
}

/** `$FOLIWAKE_CREDENTIALS_DIR`, else `$FOLIWAKE_DATA_DIR/credentials`, else none. */
export function credentialsDirOf(env: Env): string | null {
  const own = setting('CREDENTIALS_DIR', env);
  if (own) return path.resolve(own);
  const data = setting('DATA_DIR', env);
  return data ? path.join(path.resolve(data), 'credentials') : null;
}

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

const damaged = (name: string): CredentialStoreError =>
  new CredentialStoreError('CREDENTIAL_STORE_FAILED', `The stored credential ${name} cannot be read; set it again.`);

function isRecord(value: unknown): value is StoredRecord {
  if (value === null || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  return ['value', 'updatedAt', 'by', 'sha256'].every((key) => typeof record[key] === 'string');
}

function parseRecord(name: string, text: string): StoredRecord {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw damaged(name);
  }
  if (!isRecord(parsed) || sha256(parsed.value) !== parsed.sha256) throw damaged(name);
  return parsed;
}

function readRecord(file: string, name: string): StoredRecord | null {
  if (!existsSync(file)) return null;
  const stats = lstatSync(file);
  if (!stats.isFile()) throw damaged(name);
  if ((stats.mode & 0o077) !== 0) chmodSync(file, 0o600);
  return parseRecord(name, readFileSync(file, 'utf8'));
}

function ensurePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: PRIVATE_DIR });
  if ((lstatSync(dir).mode & 0o777) !== PRIVATE_DIR) chmodSync(dir, PRIVATE_DIR);
}

export interface FileBackend extends CredentialBackend {
  write(name: string, value: string, by: string): Promise<{ updatedAt: string }>;
  remove(name: string): Promise<boolean>;
  names(): Promise<string[]>;
}

export function fileBackend(dir: string): FileBackend {
  const fileOf = (name: string): string => path.join(dir, `${name}.json`);
  return {
    source: 'file',
    async read(name) {
      const record = readRecord(fileOf(name), name);
      return record === null ? null : { value: record.value, updatedAt: record.updatedAt, by: record.by };
    },
    async write(name, value, by) {
      ensurePrivateDir(dir);
      const updatedAt = new Date().toISOString();
      const record: StoredRecord = { value, updatedAt, by, sha256: sha256(value) };
      publishFile(fileOf(name), `${JSON.stringify(record)}\n`);
      return { updatedAt };
    },
    async remove(name) {
      const file = fileOf(name);
      if (!existsSync(file)) return false;
      rmSync(file);
      return true;
    },
    async names() {
      if (!existsSync(dir)) return [];
      const found = readdirSync(dir).map((entry) => FILE_NAME.exec(entry)?.[1]);
      return found.filter((name): name is string => name !== undefined).sort();
    },
  };
}
