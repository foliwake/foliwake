import { fragmentPaths } from '@foliwake/release-formats/site-chrome';
import type { StoredRule } from '@foliwake/release-formats/redirect-object';
import { type CollectionReading, folderReading } from '../collections/reading.js';
import { folderTables } from '../collections/table-source.js';
import { compileRedirects, recheckRedirects, type RedirectReview } from '../redirects/compile.js';
import { buildRedirectObject, readReleaseRedirects, storeRedirects } from '../redirects/object.js';
import { readRedirects } from '../redirects/read.js';
import type { Problem, RedirectInput } from '../redirects/rows.js';
import type { CompilationCode } from './compilation-code.js';
import type { PublishIntent } from './db.js';
import { purgeRedirects } from './redirect-purge.js';
import { PublishError } from './errors.js';
import type { LiveState } from './live-state.js';
import type { PublisherCore } from './publisher-core.js';
import type { PublisherSettings } from './publisher-settings.js';
import {
  type ContentReleaseRecord,
  type KeyPrefix,
  PREVIEW_PREFIX,
  type SiteReleaseId,
  siteReleaseKey,
  type SiteReleaseRecord,
} from './records.js';

type Entries = ContentReleaseRecord['entries'];
type Manifest = NonNullable<SiteReleaseRecord['redirects']>;

export interface RedirectReport {
  accepted: boolean;
  rows: number;
  omitted: number;
  errors: number;
  notes: number;
  examples: Problem[];
}

export interface RedirectSelection {
  base: string | null;
  manifest: Manifest;
  acceptOmissions: boolean;
}

export function redirectReport(review: RedirectReview): RedirectReport {
  const { accepted, rules, errors, omitted, notes } = review;
  return {
    accepted,
    rows: rules.length,
    omitted: omitted.length,
    errors: errors.length,
    notes: notes.length,
    examples: [...errors.slice(0, 20), ...omitted.slice(0, 20), ...notes.slice(0, 20)],
  };
}

function conflict(): never {
  throw new PublishError('PUBLISH_CONFLICT', 'Live redirects changed since review. Preview the table again.');
}

function requireConfirmation(intent: PublishIntent) {
  if (!intent.redirect_selection?.acceptOmissions) {
    throw new PublishError('PUBLISH_BAD_REQUEST', 'Review the omitted redirect rows and confirm their omission.');
  }
}

async function recheck(
  code: CompilationCode,
  sr: SiteReleaseRecord,
  entries: Entries,
  rules: ReadonlyMap<string, StoredRule>,
) {
  const chrome = await code.chromeOf(sr.code_release);
  const paths = { pages: new Set(Object.keys(entries)), fragments: fragmentPaths(chrome, entries) };
  return recheckRedirects(rules.values(), paths);
}

async function retainedPreview(
  core: PublisherCore,
  code: CompilationCode,
  intent: PublishIntent,
  sr: SiteReleaseRecord,
  entries: () => Promise<Entries>,
  live: SiteReleaseRecord,
) {
  // A migration must never adopt a different table waiting in the ordinary preview.
  const parent = sr.parent && (await core.readRecord('site-release', siteReleaseKey(sr.parent, PREVIEW_PREFIX)));
  const sameMigration = parent?.preview_update === 'migration' && parent.code_release === sr.code_release;
  const useParent = intent.preview_mode !== 'migration' || sameMigration;
  const id = useParent ? sr.parent : null;
  const from = useParent && parent ? parent : live;
  const prefix: KeyPrefix = id ? PREVIEW_PREFIX : '';
  const prior = await readReleaseRedirects(core.store, prefix, from);
  if (!prior) return;
  const review = await recheck(code, sr, await entries(), prior.rules);
  const build = review.omitted.length ? buildRedirectObject(review) : prior;
  if (!build) return;
  if (prefix && build === prior) sr.redirects = prior.manifest;
  else Object.assign(sr, await storeRedirects(core.store, PREVIEW_PREFIX, build));
  if (intent.redirect_report?.accepted === false) return;
  const old = id ? core.db.committedPreview(id) : null;
  intent.redirect_base = old ? (old.redirect_base ?? null) : (live.redirects?.digest ?? null);
  const before = old?.redirect_report;
  intent.redirect_report = before && (!before.accepted || !review.omitted.length) ? before : redirectReport(review);
}

async function checkConcurrentPreview(core: PublisherCore, intent: PublishIntent, sr: SiteReleaseRecord) {
  if (!sr.parent) return;
  const current = await core.readRecord('site-release', siteReleaseKey(sr.parent, PREVIEW_PREFIX));
  if (current.redirects?.digest !== intent.previous_redirects) {
    throw new PublishError('PUBLISH_CONFLICT', 'The preview table changed. Review the newer table first.');
  }
}

function previewRedirects(core: PublisherCore, code: CompilationCode, reading: CollectionReading) {
  const inputs = new WeakMap<PublishIntent, { input: RedirectInput; code: SiteReleaseRecord['code_release'] }>();
  async function candidate(sr: SiteReleaseRecord, entries: Entries, input: RedirectInput) {
    const chrome = await code.chromeOf(sr.code_release);
    const paths = { pages: new Set(Object.keys(entries)), fragments: fragmentPaths(chrome, entries) };
    const review = compileRedirects(input, paths);
    const build = buildRedirectObject(review);
    return { review, build };
  }

  async function previewTable(intent: PublishIntent, sr: SiteReleaseRecord, entries: () => Promise<Entries>) {
    const live = await core.readRecord('site-release', siteReleaseKey(sr.live_site_release!));
    const refresh = intent.refresh_redirects ?? intent.preview_mode !== 'selected';
    if (refresh) {
      const sources = await code.redirectsOf(sr.code_release);
      if (sources.length) {
        if (intent.rebase_count) await checkConcurrentPreview(core, intent, sr);
        else if (sr.parent) {
          const previous = await core.readRecord('site-release', siteReleaseKey(sr.parent, PREVIEW_PREFIX));
          if (previous.redirects) intent.previous_redirects = previous.redirects.digest;
        }
        // A rebase may see different pages. It must not silently substitute edits made since the first attempt.
        let pinned = inputs.get(intent);
        if (intent.rebase_count && pinned?.code !== sr.code_release) {
          throw new PublishError('PUBLISH_CONFLICT', 'Preview the table again on the current code.');
        }
        if (!pinned) {
          const input = await readRedirects(sources, reading, intent.inputs ?? null);
          pinned = { input, code: sr.code_release };
          inputs.set(intent, pinned);
        }
        const { review, build } = await candidate(sr, await entries(), pinned.input);
        intent.redirect_report = redirectReport(review);
        intent.redirect_base = live.redirects?.digest ?? null;
        if (build) {
          Object.assign(sr, await storeRedirects(core.store, PREVIEW_PREFIX, build));
          return;
        }
      } else if (!live.redirects) return;
    }
    await retainedPreview(core, code, intent, sr, entries, live);
  }
  return { previewTable: markActivation(previewTable) };
}

function selectionSteps({ readRecord, db }: PublisherCore) {
  async function selectRedirects(intent: PublishIntent, live: LiveState, acceptOmissions: boolean) {
    if (!intent.expect)
      throw new PublishError('PUBLISH_BAD_REQUEST', 'Name the reviewed preview to publish redirects.');
    const id = intent.expect.preview as SiteReleaseId;
    const sr = await readRecord('site-release', siteReleaseKey(id, PREVIEW_PREFIX));
    const reviewed = db.committedPreview(id);
    if (reviewed?.redirect_report) {
      intent.redirect_report = reviewed.redirect_report;
      if (!reviewed.redirect_report.accepted && intent.pages.length) return;
    }
    if (!sr.redirects || !reviewed?.redirect_report?.accepted || sr.code_release !== live.sr.code_release) {
      throw new PublishError('PUBLISH_BAD_REQUEST', 'Preview a valid redirect table on the current code first.');
    }
    const base = reviewed.redirect_base;
    const current = live.sr.redirects?.digest ?? null;
    if (base === undefined || (current !== base && current !== sr.redirects.digest)) conflict();
    intent.redirect_selection = { base, manifest: sr.redirects, acceptOmissions };
    if (reviewed.redirect_report.omitted && !acceptOmissions) {
      if (!intent.pages.length) requireConfirmation(intent);
      delete intent.redirect_selection;
      intent.redirect_report = { ...reviewed.redirect_report, accepted: false };
    }
  }

  return { selectRedirects };
}

function liveSteps({ readRecord, store }: PublisherCore, code: CompilationCode) {
  async function prepareLive(
    intent: PublishIntent,
    sr: SiteReleaseRecord,
    live: LiveState,
    entries: Entries,
    migration?: SiteReleaseRecord,
  ): Promise<ReadonlyMap<string, StoredRule>> {
    if (sr.operation.kind === 'rollback_full') {
      const old = await readRecord('site-release', siteReleaseKey(sr.rollback_to as SiteReleaseId));
      const target = await readReleaseRedirects(store, '', old);
      if (old.redirects) sr.redirects = old.redirects;
      return target?.rules ?? new Map();
    }
    const selected = intent.redirect_selection;
    if (selected && (live.sr.redirects?.digest ?? null) !== selected.base) {
      if (live.sr.redirects?.digest !== selected.manifest.digest) conflict();
    }
    const source = selected ? { redirects: selected.manifest } : (migration ?? live.sr);
    const prefix = selected || migration ? PREVIEW_PREFIX : '';
    const previous = await readReleaseRedirects(store, prefix, source);
    if (!previous) return new Map();
    if (migration) {
      Object.assign(sr, await storeRedirects(store, '', previous));
      return previous.rules;
    }
    // These are already final addresses. A disappearing page must never turn into a new chain.
    const review = await recheck(code, sr, entries, previous.rules);
    if (review.omitted.length) {
      if (intent.redirect_report?.accepted !== false) intent.redirect_report = redirectReport(review);
      if (selected && !selected.acceptOmissions && intent.pages.length) {
        delete intent.redirect_selection;
        intent.redirect_report.accepted = false;
        return prepareLive(intent, sr, live, entries);
      }
      if (selected) requireConfirmation(intent);
      const build = buildRedirectObject(review);
      if (build) Object.assign(sr, await storeRedirects(store, '', build));
      return new Map(review.rules.map((rule) => [rule.source, rule]));
    }
    if (selected) Object.assign(sr, await storeRedirects(store, '', previous));
    else sr.redirects = previous.manifest;
    return previous.rules;
  }

  async function liveRedirects(...args: Parameters<typeof prepareLive>) {
    const [intent, sr, live] = args;
    const rules = await prepareLive(...args);
    await purgeRedirects(store, intent.invalidation!, live.sr, sr, rules);
  }

  return { liveRedirects: markActivation(liveRedirects) };
}

// The intent is durable. Recovery checks the same capability before resending a conditional write.
function markActivation<Args extends unknown[]>(
  prepare: (intent: PublishIntent, sr: SiteReleaseRecord, ...args: Args) => Promise<void>,
) {
  return async (intent: PublishIntent, sr: SiteReleaseRecord, ...args: Args) => {
    await prepare(intent, sr, ...args);
    if (sr.redirects?.rows) intent.redirect_activation = true;
    else delete intent.redirect_activation;
  };
}

export function redirectSteps(core: PublisherCore, settings: PublisherSettings, code: CompilationCode) {
  const reading = settings.redirects?.tables ??
    settings.collections ?? {
      ...folderReading(settings.root),
      tables: () => folderTables(settings.root, settings.sourceRoots),
    };

  async function requireRedirectDelivery(intent: PublishIntent) {
    if (!intent.redirect_activation) return;
    if (intent.channel && (await settings.redirects?.delivery?.(intent.channel))) return;
    throw new PublishError(
      'PUBLISH_REDIRECTS_UNSUPPORTED',
      'Confirm redirect support on every origin before activation.',
    );
  }

  return {
    ...previewRedirects(core, code, reading),
    ...selectionSteps(core),
    ...liveSteps(core, code),
    requireRedirectDelivery,
  };
}
