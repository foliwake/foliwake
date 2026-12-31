import { isOpenPath, type AccessConfig } from '@foliwake/release-formats/access';
import {
  parseRedirectObject,
  redirectKey,
  redirectSlot,
  type RedirectPart,
  validRedirectManifest,
} from '@foliwake/release-formats/redirect-object';
import {
  matchingRule,
  otherSlash,
  parts,
  redirectDestination,
  requestRedirectPath,
  type RedirectRule,
} from '@foliwake/release-formats/redirects';
import { PATH_MAX_LENGTH, PATH_PATTERN } from '@foliwake/release-formats/constants';
import type { KeyPrefix, RedirectManifest } from '@foliwake/versioned-repository/foliwake-records';
import { readBounded, type Store } from '@foliwake/versioned-repository/store';
import type { BoundedMap } from './bounded-map.js';
import { Unavailable } from './errors.js';

export type RedirectLookup = (release: string, path: string, token: string | null) => Promise<RedirectRule | null>;

type Table = ReadonlyMap<string, RedirectRule> & { parts: ReadonlyMap<number, RedirectPart> };
type Reference = RedirectManifest | RedirectPart;

/** Charge parsed rows to the same budget as release records. Concurrent misses share just the table, never a grant. */
export function redirectTables(
  store: Pick<Store, 'get' | 'getStream' | 'readBounded'>,
  cache: BoundedMap<unknown>,
  prefix: KeyPrefix = '',
) {
  const pending = new Map<string, Promise<Table>>();

  async function read(key: string, id: string, manifest: Reference) {
    const object = await readBounded(store, key, manifest.bytes);
    const rules = object.status === 'ok' && parseRedirectObject(object.body, manifest);
    if (!rules) throw new Unavailable('Missing or invalid redirect object');
    // Keep only canonical ASCII addresses and the decision. Budget one byte per input byte
    // plus map slots, string headers and a small row object per source, including exceptions.
    const answers = new Map<string, RedirectRule>();
    for (const { source, status, destination, exactOnly } of rules.values()) {
      answers.set(source, { source, status, destination, exactOnly });
    }
    const table = Object.assign(answers, { suppressed: rules.suppressed, parts: rules.parts });
    const cost = manifest.bytes + (answers.size + rules.suppressed.size + rules.parts.size) * 240;
    cache.set(id, table, cost);
    return table;
  }

  async function load(manifest: Reference): Promise<Table> {
    const key = redirectKey(manifest.digest, prefix);
    const kind = 'slot' in manifest ? [manifest.slot, manifest.omitted] : manifest.format;
    const id = [key, kind, manifest.bytes, manifest.rows].join(':');
    const cached = cache.get(id) as Table | undefined;
    if (cached) return cached;
    const running = pending.get(id);
    if (running) return running;
    const loading = read(key, id, manifest).finally(() => pending.delete(id));
    pending.set(id, loading);
    return loading;
  }

  return async (manifest: RedirectManifest, path: string) => {
    if (!validRedirectManifest(manifest)) throw new Unavailable('Invalid redirect manifest');
    const root = await load(manifest);
    if (!root.parts.size) return matchingRule(root, path);
    const slot = redirectSlot(path);
    const part = root.parts.get(slot);
    if (part) return matchingRule(await load(part), path, root);
    // Match the cold read count of a hidden row. An unrelated part cannot affect this slot, even if missing.
    const filler = [...root.parts.values()][slot % root.parts.size]!;
    await load(filler).catch(() => undefined);
    return matchingRule(root, path);
  };
}

export async function lookupRule(table: ReturnType<typeof redirectTables>, manifest: RedirectManifest, path: string) {
  const normalized = requestRedirectPath(path);
  if (!normalized) return null;
  const rule = await table(manifest, normalized);
  if (!rule) return null;
  const { source, status, destination } = rule;
  return { source, status, destination };
}

interface Permissions {
  config: AccessConfig | null;
  denied(path: string): boolean;
  token(path: string): Promise<boolean>;
}

/** Recheck even a broker answer. An alias must not make a closed source public. */
export async function allowedRedirect(path: string, rule: RedirectRule, permissions: Permissions): Promise<boolean> {
  const canonical = requestRedirectPath(path);
  if (!canonical || (rule.source !== canonical && rule.source !== otherSlash(canonical))) return false;
  const paths = new Set([path, canonical, rule.source, canonical.replace(/\/$/, '') || '/']);
  if (rule.status === 410) {
    if (rule.destination !== null) return false;
  } else {
    const address = rule.destination;
    if (![301, 302, 308].includes(rule.status) || !address || redirectDestination(address) !== address) return false;
    const target = parts(address).path;
    if (target.length > PATH_MAX_LENGTH || !PATH_PATTERN.test(target) || target === canonical) return false;
    paths.add(target);
  }
  for (const address of paths) {
    if (permissions.denied(address)) return false;
    if (!isOpenPath(permissions.config, address) && !(await permissions.token(address))) return false;
  }
  return true;
}
