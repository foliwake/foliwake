// FOLIWAKE_READERS: the module that says, for each site, which readers get the full version of its pages with closed
// blocks. It is the installation's own trusted code: it runs inside the server and can see whatever the server sees.
//
//   export default (siteId) => provider   // { read(request) }, or null for a site without one
//
// A server whose module cannot be used does not start: its members would get the public pages, and nobody would know.
import { pathToFileURL } from 'node:url';

import type { ReaderProvider } from '@foliwake/origin/server';

import { SettingsError } from './settings.js';

/** The provider of a site, the same one until the server restarts; null: the site has none. */
export type ReadersOf = (siteId: string) => ReaderProvider | null;

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const isProvider = (value: unknown): value is ReaderProvider =>
  typeof value === 'object' && value !== null && typeof (value as Partial<ReaderProvider>).read === 'function';

async function defaultExportOf(file: string): Promise<(siteId: string) => unknown> {
  let loaded: { default?: unknown };
  try {
    loaded = (await import(pathToFileURL(file).href)) as { default?: unknown };
  } catch (error) {
    throw new SettingsError(`FOLIWAKE_READERS: ${file} cannot be loaded: ${messageOf(error)}`);
  }
  if (typeof loaded.default === 'function') return loaded.default as (siteId: string) => unknown;
  throw new SettingsError(`FOLIWAKE_READERS: ${file} must export a default function: (siteId) => provider or null.`);
}

function providerOf(file: string, create: (siteId: string) => unknown, siteId: string): ReaderProvider | null {
  let provider: unknown;
  try {
    provider = create(siteId);
  } catch (error) {
    throw new SettingsError(`FOLIWAKE_READERS: ${file} failed for the site ${siteId}: ${messageOf(error)}`);
  }
  if (provider === null || isProvider(provider)) return provider;
  throw new SettingsError(`FOLIWAKE_READERS: ${file} must give a provider with \`read\`, or null, for ${siteId}.`);
}

export async function loadReaders(file: string | null): Promise<ReadersOf> {
  if (file === null) return () => null;
  const create = await defaultExportOf(file);
  const made = new Map<string, ReaderProvider | null>();
  return (siteId) => {
    const known = made.get(siteId);
    if (known !== undefined) return known;
    const provider = providerOf(file, create, siteId);
    made.set(siteId, provider);
    return provider;
  };
}
