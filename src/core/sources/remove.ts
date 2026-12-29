// The work of `sources.removePlan` and `sources.remove`: the steps of
// src/operations/source-removal/ over a site's settings, its state database and its storage.
import { publishedPagesReader } from '../../operations/site-content.js';
import {
  type RemovalPlan,
  type RemovalWarning,
  RemovalOutdated,
  RemovalRefused,
  finishRemoval,
  markRetired,
  planRemoval,
  repairText,
} from '../../operations/source-removal/removal.js';
import { type CredentialedSite, assertCredentials } from '../../sites/config.js';
import { DEFAULT_ORG } from '../../sites/org.js';
import type { JsonObject } from '../../sites/store/types.js';
import { loadRegistry } from '../../sources/registry.js';
import { openStoreToRead } from '../../store/index.js';
import { credentialUses } from '../credentials/uses.js';
import { CoreFailure, refusal } from '../errors.js';
import type { Grant } from '../grants.js';
import type { CoreRuntime, CoreSite } from '../runtime.js';
import { refuseOrganisationOverreach } from '../sites/tenant-rules.js';
import type { RemoveAnswer, RemoveInput, RemovePlanInput } from './remove-schema.js';
import { readSiteEntry, writeSiteEntry } from './site-entry.js';

export const SOURCE_REMOVED_AUDIT_ACTION = 'site.source.removed';

/** Another write of the settings may come in between: the entry alone is taken out of what they are then. */
const WRITE_ATTEMPTS = 5;
/** The settings file cannot be written by this process. */
const READ_ONLY = new Set(['EACCES', 'EPERM', 'EROFS']);

const isObject = (value: unknown): value is JsonObject =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const sourcesOf = (entry: JsonObject): JsonObject[] =>
  Array.isArray(entry.sources) ? entry.sources.filter(isObject) : [];

async function settingsNow(runtime: CoreRuntime, siteId: string) {
  const at = await readSiteEntry(runtime, siteId);
  const sources = sourcesOf(at.entry).map((source) => ({
    id: String(source.id),
    plugin: String(source.plugin),
    enabled: source.enabled !== false,
  }));
  return { revision: at.revision, sources };
}

/** The site as its settings load now: without a source that was just taken out. */
async function freshSite(runtime: CoreRuntime, siteId: string): Promise<CredentialedSite> {
  const site = (await runtime.freshSiteSettings(siteId)) ?? (await runtime.siteSettings(siteId));
  assertCredentials({ file: site.configFile }, site);
  return site;
}

async function jobOf(runtime: CoreRuntime, siteId: string, source: string) {
  const site = await freshSite(runtime, siteId);
  return {
    site,
    source,
    store: openStoreToRead(site.store),
    publishedPages: publishedPagesReader(site),
    settings: () => settingsNow(runtime, siteId),
    now: () => new Date(),
  };
}

/** The credentials the entry names and no other source of this installation does. */
async function ownCredentials(runtime: CoreRuntime, siteId: string, sourceId: string): Promise<string[]> {
  const entry = sourcesOf((await readSiteEntry(runtime, siteId)).entry).find((source) => source.id === sourceId);
  const names = Object.values(isObject(entry?.credentials) ? entry.credentials : {}).map(String);
  const uses = await credentialUses(runtime, await runtime.sites());
  const others = new Set(uses.filter((use) => use.site !== siteId || use.source !== sourceId).map((use) => use.name));
  return [...new Set(names)].filter((name) => !others.has(name)).sort();
}

/** Compared just now, or recorded before; nothing before the removal. */
function previewOf({ facts, comparison }: RemovalPlan): Pick<RemoveAnswer, 'preview'> {
  if (comparison) return { preview: { ...comparison, checked: false } };
  if (!facts.retired) return {};
  return { preview: { release: facts.retired.checked_preview, problem: null, checked: true } };
}

function answerOf(site: string, plan: RemovalPlan, credentials: string[], more: RemovalWarning[]): RemoveAnswer {
  const { facts, refusals, warnings, comparison, files, next } = plan;
  const { source, plugin, settings, retired, entry, live, previewOnly, owned, preview, lost } = facts;
  return {
    site,
    source,
    plugin,
    next,
    expect: { revision: settings.revision, preview, repair: lost?.sources ?? [] },
    ...(retired ? { retired: { at: retired.retired_at, by: retired.retired_by } } : {}),
    inSettings: entry !== null,
    pages: { live: live.length, previewOnly: previewOnly.length, owned },
    ...previewOf(plan),
    files,
    credentials,
    refusals: refusals.map(({ code, message, pages, more: others }) => ({ code, message, pages, more: others })),
    warnings: [...warnings, ...more],
  };
}

async function planNow(
  runtime: CoreRuntime,
  site: CoreSite,
  source: string,
  more: RemovalWarning[] = [],
): Promise<RemoveAnswer> {
  const plan = await planRemoval(await jobOf(runtime, site.id, source));
  return answerOf(site.id, plan, await ownCredentials(runtime, site.id, source), more);
}

export async function planRemoveSource(
  runtime: CoreRuntime,
  site: CoreSite,
  input: RemovePlanInput,
): Promise<RemoveAnswer> {
  return planNow(runtime, site, input.source);
}

const settingsMoved = () =>
  refusal('CONFIG_CONFLICT', 'conflict', 'The site settings changed since they were read; read them again and retry.');

/** What stopped the mark, as an answer of core. */
function refusedAs(error: unknown): unknown {
  if (error instanceof RemovalOutdated) {
    if (error.what === 'settings') return settingsMoved();
    const what = error.what === 'preview' ? 'The preview' : 'What the removal would do';
    const message = `${what} changed since the plan was shown; nothing was changed. Look at the plan again.`;
    return refusal('SOURCE_REMOVE_CHANGED', 'conflict', message);
  }
  if (!(error instanceof RemovalRefused)) return error;
  const [first] = error.refusals;
  const { code, category } = first;
  return new CoreFailure({ code, category, message: error.message, retryable: category === 'busy' }, error);
}

function audit(runtime: CoreRuntime, site: CoreSite, grant: Grant, source: string): void {
  const entry = {
    action: SOURCE_REMOVED_AUDIT_ACTION,
    org: site.org ?? DEFAULT_ORG,
    details: { site: site.id, source },
  };
  runtime.people?.audit(entry, grant.principal);
}

const isConflict = (error: unknown): boolean =>
  error instanceof CoreFailure && error.coreError.code === 'CONFIG_CONFLICT';

/** Takes the one entry out of the settings as they are now; nothing to do when they do not name it. */
async function takeOut(runtime: CoreRuntime, site: CoreSite, grant: Grant, source: string): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    const at = await readSiteEntry(runtime, site.id);
    const sources = sourcesOf(at.entry);
    if (!sources.some(({ id }) => id === source)) return;
    const next = { ...at.entry, sources: sources.filter(({ id }) => id !== source) };
    if (!grant.installation) refuseOrganisationOverreach(site.id, at.entry, next, await loadRegistry());
    try {
      await writeSiteEntry(runtime, at, site.id, next, grant.principal);
      return;
    } catch (error) {
      if (!isConflict(error) || attempt >= WRITE_ATTEMPTS) throw error;
    }
  }
}

/** takeOut(), where a settings file nobody may write here is no failure: the source is out, the entry is named. */
async function settingsStep(
  runtime: CoreRuntime,
  site: CoreSite,
  grant: Grant,
  source: string,
): Promise<RemovalWarning[]> {
  try {
    await takeOut(runtime, site, grant, source);
    return [];
  } catch (error) {
    if (!READ_ONLY.has(String((error as NodeJS.ErrnoException).code))) throw error;
    const message =
      `The settings file cannot be written here. Source "${source}" is out of the site already; take its entry out ` +
      'of "sources" by hand.';
    return [{ code: 'SOURCE_ENTRY_LEFT', message }];
  }
}

export async function removeSource(
  runtime: CoreRuntime,
  site: CoreSite,
  grant: Grant,
  { source, expect }: RemoveInput,
): Promise<RemoveAnswer> {
  const before = await jobOf(runtime, site.id, source);
  const facts = await markRetired(before, expect, grant.principal).catch((error: unknown) => {
    throw refusedAs(error);
  });
  if (facts.lost) {
    // Nothing else in this step: which source goes on, and how, is asked for each of them.
    for (const one of facts.lost.sources) audit(runtime, site, grant, one);
    const message = repairText(facts.lost, true);
    return planNow(runtime, site, source, [{ code: 'SOURCE_REMOVE_REPAIRED', message }]);
  }
  if (!facts.retired) audit(runtime, site, grant, source);
  const left = await settingsStep(runtime, site, grant, source);
  // Read again: the settings load without the source from the mark on.
  await finishRemoval(await jobOf(runtime, site.id, source), facts);
  return planNow(runtime, site, source, left);
}
