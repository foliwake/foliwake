// Where a server keeps its sites and how a process opens them: the configuration
// file says `"siteStore": {"kind": "sqlite"}` and the sites are in the server's
// own database, `.<file name>.auth/accounts.sqlite` (one file for accounts, organisations, memberships,
// invitations, CLI keys, audit and sites; `sites.org` references `organizations.id`). The folder is
// private (0700, files 0600). One connection per database and process, kept
// open for the process's life.
import { chmodSync, closeSync, existsSync, mkdirSync, openSync } from 'node:fs';
import path from 'node:path';

import { SqliteSiteStore } from './sqlite.js';
import type { SiteStore } from './types.js';

/** `siteStore` of a server's configuration file, resolved. */
export interface SiteStoreSetting {
  kind: 'sqlite';
  /** Absolute path of the database. */
  file: string;
}

/** The setting as a loaded configuration holds it: with the server file's revision it was read at (src/sites/server-file.ts). */
export type LoadedSiteStore = SiteStoreSetting & { fileRevision: string };

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

/** The server's database beside a configuration file (the accounts' file, src/auth/server-auth.ts). */
export function serverDatabaseFile(configFile: string): string {
  return path.join(path.dirname(configFile), `.${path.basename(configFile)}.auth`, 'accounts.sqlite');
}

/** The problems of a `siteStore` value as written (absent: none). */
export function siteStoreProblems(value: unknown): string[] {
  if (value === undefined) return [];
  if (!isObject(value) || value.kind !== 'sqlite') return ['"siteStore" must be {"kind": "sqlite"}'];
  const extra = Object.keys(value).filter((key) => key !== 'kind');
  return extra.map((key) => `unknown key "siteStore.${key}"`);
}

const opened = new Map<string, SiteStore>();

/** The process's connection to the database of this setting, opened (and created empty) once. */
export function openSiteStore(setting: SiteStoreSetting): SiteStore {
  const known = opened.get(setting.file);
  if (known) return known;
  const dir = path.dirname(setting.file);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  closeSync(openSync(setting.file, 'a', 0o600));
  for (const each of [setting.file, `${setting.file}-wal`, `${setting.file}-shm`]) if (existsSync(each)) chmodSync(each, 0o600);
  const store = new SqliteSiteStore(setting.file);
  opened.set(setting.file, store);
  return store;
}

/** The site store of a server configuration file (whether or not the file names it yet). */
export function openServerSiteStore(configFile: string): SiteStore {
  return openSiteStore({ kind: 'sqlite', file: serverDatabaseFile(path.resolve(configFile)) });
}

/** Closes every connection this process opened (tests, and a process that ends its work). */
export function closeSiteStores(): void {
  for (const store of opened.values()) store.close();
  opened.clear();
}
