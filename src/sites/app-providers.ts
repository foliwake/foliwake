// The `{provider: "app"}` entries of `cache.providers` (contract §8.7): apps told after the caches.
// Unlike caches, a site may list several; each needs a distinct `id` once there are two (default: the
// URL's host). The URL never reaches a log or a refresh row (it may carry a path token): rows name
// `app <id>`. The secret is named by variable only and resolved through the CredentialProvider.
import type { AppHookSettings } from '../shared/config.js';
import { hookUrlProblem, hooksAllowPrivate } from '../shared/hook-address.js';

const ENV_NAME = /^[A-Z_][A-Z0-9_]{0,127}$/;
const APP_ID = /^[a-z0-9][a-z0-9.-]{0,62}$/;

type Entry = Record<string, unknown>;
type RawApp = { id?: string; url: string; secretEnv: string };

function hostOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}

/** The id of an entry as its refresh rows name it. */
export const appIdOf = (entry: { id?: unknown; url?: unknown }): string =>
  typeof entry.id === 'string' ? entry.id : hostOf(String(entry.url ?? ''));

export function appsOf(entries: readonly RawApp[]): AppHookSettings[] {
  return entries.map((entry) => ({ id: appIdOf(entry), url: entry.url, secretEnv: entry.secretEnv }));
}

function entryProblems(entry: Entry, where: string): string[] {
  const problems: string[] = [];
  if (entry.id !== undefined && !APP_ID.test(String(entry.id))) {
    problems.push(`${where}: an "app" provider's "id" must be lowercase letters, digits, dots or dashes`);
  }
  if (!ENV_NAME.test(String(entry.secretEnv ?? ''))) {
    problems.push(`${where}: an "app" provider needs "secretEnv" naming its signing secret's variable`);
  }
  const urlProblem = hookUrlProblem(entry.url, hooksAllowPrivate());
  if (urlProblem) problems.push(`${where}: an "app" provider's "url" ${urlProblem}`);
  return problems;
}

function idProblems(entries: readonly Entry[], where: string): string[] {
  if (entries.length > 1 && entries.some((entry) => entry.id === undefined)) {
    return [`${where}: with several "app" providers, each needs its own "id"`];
  }
  const ids = entries.map(appIdOf);
  const twice = ids.find((id, index) => ids.indexOf(id) !== index);
  return twice === undefined ? [] : [`${where}: "cache.providers" lists the app "${twice}" twice`];
}

export function appProviderProblems(entries: readonly Entry[], where: string): string[] {
  return [...entries.flatMap((entry) => entryProblems(entry, where)), ...idProblems(entries, where)];
}
