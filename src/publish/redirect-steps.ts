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
import {
  type AcceptTable,
  activationSteps,
  damagedTable,
  onlyRedirects,
  reportFallback,
} from './redirect-activation.js';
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
  message?: string;
  rows: number;
  omitted: number;
  errors: number;
  notes: number;
  examples: Problem[];
}

export interface RedirectSelection {
  base: string | null;
  manifest: Manifest | null;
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
  if (!prior) {
    const review = id && core.db.committedPreview(id);
    if (review && review.redirect_report && !intent.redirect_report) {
      intent.redirect_report = review.redirect_report;
      intent.redirect_base = review.redirect_base ?? null;
    }
    return;
  }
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

function previewRedirects(
  core: PublisherCore,
  code: CompilationCode,
  reading: CollectionReading,
  acceptTable: AcceptTable,
) {
  const inputs = new WeakMap<PublishIntent, { input: RedirectInput; code: SiteReleaseRecord['code_release'] }>();
  async function candidate(sr: SiteReleaseRecord, entries: Entries, input: RedirectInput) {
    const chrome = await code.chromeOf(sr.code_release);
    const paths = { pages: new Set(Object.keys(entries)), fragments: fragmentPaths(chrome, entries) };
    const review = compileRedirects(input, paths);
    const build = buildRedirectObject(review);
    return { review, build };
  }

  async function prepare(intent: PublishIntent, sr: SiteReleaseRecord, entries: () => Promise<Entries>) {
    const live = await core.readRecord('site-release', siteReleaseKey(sr.live_site_release!));
    const refresh = intent.refresh_redirects ?? intent.preview_mode !== 'selected';
    if (refresh) {
      const sources = await code.redirectsOf(sr.code_release);
      if (sources.length || live.redirects) {
        const previous = sr.parent
          ? await core.readRecord('site-release', siteReleaseKey(sr.parent, PREVIEW_PREFIX))
          : null;
        if (intent.rebase_count) await checkConcurrentPreview(core, intent, sr);
        else if (previous?.redirects) intent.previous_redirects = previous.redirects.digest;
        intent.redirect_base = live.redirects?.digest ?? null;
        if (!sources.length) {
          // Removing the setting reviews a removal. No empty object survives on a site without the feature.
          intent.redirect_report = { accepted: true, rows: 0, errors: 0, notes: 0, omitted: 0, examples: [] };
          return;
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
        if (build && (await acceptTable(intent, previous, build.manifest, review.rules))) {
          Object.assign(sr, await storeRedirects(core.store, PREVIEW_PREFIX, build));
          return;
        }
      } else return;
    }
    await retainedPreview(core, code, intent, sr, entries, live);
  }
  async function previewTable(...args: Parameters<typeof prepare>) {
    const [intent] = args;
    delete intent.redirect_activation;
    try {
      await prepare(...args);
    } catch (error) {
      damagedTable(intent, error);
    }
  }
  return { previewTable };
}

function selectionSteps({ readRecord, db }: PublisherCore) {
  async function select(intent: PublishIntent, live: LiveState, acceptOmissions: boolean) {
    if (!intent.expect)
      throw new PublishError('PUBLISH_BAD_REQUEST', 'Name the reviewed preview to publish redirects.');
    const id = intent.expect.preview as SiteReleaseId;
    const sr = await readRecord('site-release', siteReleaseKey(id, PREVIEW_PREFIX));
    const reviewed = db.committedPreview(id);
    if (reviewed?.redirect_report) {
      intent.redirect_report = reviewed.redirect_report;
      if (!reviewed.redirect_report.accepted && intent.pages.length) {
        reportFallback(intent, reviewed.redirect_report.message ?? 'Kept live redirects. Correct the rejected table.');
        return;
      }
    }
    const removal = reviewed?.redirect_report?.rows === 0 && !sr.redirects;
    if (
      !reviewed?.redirect_report?.accepted ||
      sr.code_release !== live.sr.code_release ||
      (!sr.redirects && !removal)
    ) {
      throw new PublishError('PUBLISH_BAD_REQUEST', 'Preview a valid redirect table on the current code first.');
    }
    const base = reviewed.redirect_base;
    const current = live.sr.redirects?.digest ?? null;
    const next = sr.redirects?.digest ?? null;
    if (base === undefined || (current !== base && current !== next)) conflict();
    intent.redirect_selection = { base, manifest: sr.redirects ?? null, acceptOmissions };
    if (reviewed.redirect_report.omitted && !acceptOmissions && current !== next) {
      if (!intent.pages.length) requireConfirmation(intent);
      delete intent.redirect_selection;
      reportFallback(intent, 'Kept live redirects. Review the omitted rows and confirm their omission.');
    }
  }

  async function selectRedirects(...args: Parameters<typeof select>) {
    const [intent] = args;
    try {
      await select(...args);
    } catch (error) {
      if (!(error instanceof PublishError) || onlyRedirects(intent)) throw error;
      reportFallback(intent, 'Kept live redirects. ' + error.message);
    }
  }
  return { selectRedirects };
}

async function rollbackRedirects({ readRecord, store }: PublisherCore, sr: SiteReleaseRecord) {
  const old = await readRecord('site-release', siteReleaseKey(sr.rollback_to as SiteReleaseId));
  const target = await readReleaseRedirects(store, '', old);
  if (old.redirects) sr.redirects = old.redirects;
  return target?.rules ?? new Map<string, StoredRule>();
}

function liveSteps(core: PublisherCore, code: CompilationCode, acceptTable: AcceptTable) {
  const { store } = core;
  async function prepareLive(
    intent: PublishIntent,
    sr: SiteReleaseRecord,
    live: LiveState,
    entries: Entries,
    migration?: SiteReleaseRecord,
  ): Promise<ReadonlyMap<string, StoredRule>> {
    if (sr.operation.kind === 'rollback_full') return rollbackRedirects(core, sr);
    const selected = intent.redirect_selection;
    const current = live.sr.redirects?.digest ?? null;
    if (selected && current !== selected.base && current !== (selected.manifest?.digest ?? null)) {
      if (onlyRedirects(intent)) conflict();
      reportFallback(intent, 'Kept live redirects because they changed since review.');
      delete intent.redirect_selection;
      return prepareLive(intent, sr, live, entries);
    }
    if (selected && !selected.manifest) return new Map();
    const source = selected ? { redirects: selected.manifest! } : (migration ?? live.sr);
    const prefix = selected || migration ? PREVIEW_PREFIX : '';
    let previous;
    try {
      previous = await readReleaseRedirects(store, prefix, source);
    } catch (error) {
      if (!prefix || !live.sr.redirects) throw error;
      damagedTable(intent, error);
      delete intent.redirect_selection;
      reportFallback(intent, 'Kept live redirects. The reviewed table is missing or damaged. Preview it again.');
      // A page in this publication can still replace a source or remove a destination.
      return prepareLive(intent, sr, live, entries);
    }
    if (!previous) return new Map();
    // These are already final addresses. A disappearing page must never turn into a new chain.
    const review = await recheck(code, sr, entries, previous.rules);
    if (review.omitted.length) {
      if (intent.redirect_report?.accepted !== false) intent.redirect_report = redirectReport(review);
      if (selected && !selected.acceptOmissions && !onlyRedirects(intent)) {
        delete intent.redirect_selection;
        reportFallback(intent, 'Kept live redirects. Review the new omissions before publishing the table.');
        return prepareLive(intent, sr, live, entries);
      }
      if (selected) requireConfirmation(intent);
    }
    const build = review.omitted.length ? buildRedirectObject(review) : previous;
    if (!build) return new Map();
    if (prefix && !(await acceptTable(intent, live.sr, build.manifest, review.rules))) {
      delete intent.redirect_selection;
      return prepareLive(intent, sr, live, entries);
    }
    if (prefix || build !== previous) Object.assign(sr, await storeRedirects(store, '', build));
    else sr.redirects = previous.manifest;
    if (build === previous) return previous.rules;
    return new Map(review.rules.map((rule) => [rule.source, rule]));
  }

  async function liveRedirects(...args: Parameters<typeof prepareLive>) {
    const [intent, sr, live] = args;
    delete intent.redirect_urls;
    delete intent.redirect_activation;
    let rules: ReadonlyMap<string, StoredRule>;
    try {
      rules = await prepareLive(...args);
    } catch (error) {
      if (intent.kind === 'rollback_full') throw error;
      damagedTable(intent, error);
      rules = new Map();
    }
    const scope = intent.invalidation!;
    const original = scope.urls;
    await purgeRedirects(store, scope, live.sr, sr, rules);
    if (intent.redirect_activation && original !== scope.urls) {
      const unchanged = new Set(original);
      intent.redirect_urls = scope.urls.filter((url) => !unchanged.has(url));
    }
  }
  return { liveRedirects };
}

export function redirectSteps(core: PublisherCore, settings: PublisherSettings, code: CompilationCode) {
  const reading = settings.redirects?.tables ??
    settings.collections ?? {
      ...folderReading(settings.root),
      tables: () => folderTables(settings.root, settings.sourceRoots),
    };

  const { acceptTable, requireRedirectDelivery, reportKnownIssue } = activationSteps(core.store, settings);
  const { previewTable } = previewRedirects(core, code, reading, acceptTable);
  const { liveRedirects } = liveSteps(core, code, acceptTable);
  return {
    async previewTable(...args: Parameters<typeof previewTable>) {
      await previewTable(...args);
      reportKnownIssue(args[0], args[1]);
    },
    ...selectionSteps(core),
    async liveRedirects(...args: Parameters<typeof liveRedirects>) {
      await liveRedirects(...args);
      const [intent, release, live] = args;
      delete intent.changes_redirects;
      if (release.redirects?.digest !== live.sr.redirects?.digest) intent.changes_redirects = true;
      reportKnownIssue(args[0], args[1]);
    },
    requireRedirectDelivery,
  };
}
