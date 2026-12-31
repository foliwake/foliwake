import { fragmentPaths } from '@foliwake/release-formats/site-chrome';
import { PREFIX_SCHEMA, type StoredRule } from '@foliwake/release-formats/redirect-object';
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
import { restoreTable, retainOccupied } from './redirect-occupied.js';
import { confirmed, retainOmissions } from './redirect-review.js';
import { selectedTable, selectionSteps } from './redirect-selection.js';
import { reusable } from './redirect-reuse.js';
import { purgeRedirects } from './redirect-purge.js';
import { PublishError } from './errors.js';
import type { LiveState } from './live-state.js';
import type { PublisherCore } from './publisher-core.js';
import type { PublisherSettings } from './publisher-settings.js';
import {
  type ContentReleaseRecord,
  contentReleaseKey,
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
  proof?: { key: string; token: string };
  occupied?: { digest: string; changed: boolean; result?: string };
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

async function pagePaths(code: CompilationCode, sr: SiteReleaseRecord, entries: Entries) {
  const chrome = await code.chromeOf(sr.code_release);
  return { pages: new Set(Object.keys(entries)), fragments: fragmentPaths(chrome, entries) };
}

async function retainedPreview(
  core: PublisherCore,
  code: CompilationCode,
  intent: PublishIntent,
  sr: SiteReleaseRecord,
  entries: () => Promise<Entries>,
  live: SiteReleaseRecord,
  acceptTable: AcceptTable,
) {
  // A migration must never adopt a different table waiting in the ordinary preview.
  const parent = sr.parent && (await core.readRecord('site-release', siteReleaseKey(sr.parent, PREVIEW_PREFIX)));
  const sameMigration = parent?.preview_update === 'migration' && parent.code_release === sr.code_release;
  const useParent = intent.preview_mode !== 'migration' || sameMigration;
  const id = useParent ? sr.parent : null;
  const from = useParent && parent ? parent : live;
  const prefix: KeyPrefix = id ? PREVIEW_PREFIX : '';
  const old = id ? core.db.committedPreview(id) : null;
  if (prefix && old?.redirect_report?.accepted && from.redirects?.format === PREFIX_SCHEMA) {
    const key = contentReleaseKey(from.content_release, prefix);
    const previous = await core.readRecord('content-release', key);
    if (await reusable(core, code, prefix, from, sr, previous.entries, await entries())) {
      await acceptTable(intent, from, from.redirects, []);
      sr.redirects = from.redirects;
      if (intent.redirect_report?.accepted === false) return;
      intent.redirect_base = old.redirect_base ?? null;
      intent.redirect_report = old.redirect_report;
      retainOmissions(core.db, intent, old, []);
      if (old.redirect_occupied_digest) intent.redirect_occupied_digest = old.redirect_occupied_digest;
      return;
    }
  }
  const prior = await readReleaseRedirects(core.store, prefix, from);
  if (!prior) {
    const review = id && core.db.committedPreview(id);
    if (review && review.redirect_report && !intent.redirect_report) {
      intent.redirect_report = review.redirect_report;
      intent.redirect_base = review.redirect_base ?? null;
      retainOmissions(core.db, intent, review, []);
    }
    return;
  }
  const pages = await entries();
  const paths = await pagePaths(code, sr, pages);
  const review = recheckRedirects(prior.rules.values(), paths, prior.rules.suppressed);
  const build = review.omitted.length ? buildRedirectObject(review) : prior;
  if (!build) return;
  if (!(await acceptTable(intent, parent, build.manifest, review.rules))) {
    if (parent?.redirects) throw new PublishError('PUBLISH_REDIRECTS_UNSUPPORTED', intent.redirect_report!.message!);
    return;
  }
  if (prefix && build === prior) sr.redirects = prior.manifest;
  else Object.assign(sr, await storeRedirects(core.store, PREVIEW_PREFIX, build));
  if (intent.redirect_report?.accepted === false) return;
  intent.redirect_base = old ? (old.redirect_base ?? null) : (live.redirects?.digest ?? null);
  const before = old?.redirect_report;
  intent.redirect_report = before && (!before.accepted || !review.omitted.length) ? before : redirectReport(review);
  if (intent.redirect_report.accepted) {
    retainOmissions(core.db, intent, old, review.omitted);
    retainOccupied(core.db, intent, old, [...prior.rules.values()], pages, paths, review);
  }
}

function checkConcurrentPreview(core: PublisherCore, intent: PublishIntent, previous: SiteReleaseRecord | null) {
  const parent = intent.base?.site_release;
  const prior = parent ? core.db.committedPreview(parent) : null;
  const digest = previous?.redirects?.digest;
  const occupied = prior?.redirect_occupied_digest;
  const revision = occupied ? digest + '/' + occupied : digest;
  if (!intent.rebase_count) intent.previous_redirects = revision;
  else if (revision !== intent.previous_redirects) {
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
    const paths = await pagePaths(code, sr, entries);
    const review = compileRedirects(input, paths);
    const build = buildRedirectObject(review);
    return { review, build, paths };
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
        checkConcurrentPreview(core, intent, previous);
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
        const pages = await entries();
        const { review, build, paths } = await candidate(sr, pages, pinned.input);
        intent.redirect_report = redirectReport(review);
        if (build && (await acceptTable(intent, previous, build.manifest, review.rules))) {
          retainOmissions(core.db, intent, null, review.omitted);
          retainOccupied(core.db, intent, null, pinned.input.rows, pages, paths, review);
          Object.assign(sr, await storeRedirects(core.store, PREVIEW_PREFIX, build));
          return;
        }
      } else return;
    }
    await retainedPreview(core, code, intent, sr, entries, live, acceptTable);
  }
  async function previewTable(...args: Parameters<typeof prepare>) {
    const [intent] = args;
    delete intent.redirect_activation;
    delete intent.redirect_omissions;
    delete intent.redirect_omissions_digest;
    delete intent.redirect_occupied_digest;
    try {
      await prepare(...args);
    } catch (error) {
      damagedTable(intent, error);
    }
  }
  return { previewTable };
}

async function rollbackRedirects(
  { readRecord, store }: PublisherCore,
  sr: SiteReleaseRecord,
  intent: PublishIntent,
  live: LiveState,
  acceptTable: AcceptTable,
) {
  const old = await readRecord('site-release', siteReleaseKey(sr.rollback_to as SiteReleaseId));
  const target = await readReleaseRedirects(store, '', old);
  if (target) {
    await acceptTable(intent, live.sr, target.manifest, target.rules.values());
    sr.redirects = target.manifest;
  }
  return target?.rules ?? new Map<string, StoredRule>();
}

function reportLive(
  core: PublisherCore,
  intent: PublishIntent,
  review: RedirectReview,
  restored: ReturnType<typeof restoreTable>,
) {
  const selected = intent.redirect_selection;
  if (intent.redirect_report?.accepted === false) return;
  if (!selected?.occupied && !review.omitted.length) return;
  // A rebase starts with the preview count again. The previous attempt may have freed different rows.
  const prior = selected && intent.expect ? core.db.committedPreview(intent.expect.preview)?.redirect_report : null;
  if (prior && !restored && !review.omitted.length) {
    intent.redirect_report = prior;
    return;
  }
  const report = redirectReport(review);
  if (prior) {
    report.omitted += prior.omitted - (restored?.count ?? 0);
    const examples = prior.examples.filter((item) => {
      if (item.code !== 'REDIRECT_SOURCE_OCCUPIED' && item.code !== 'REDIRECT_TARGET_MISSING') return false;
      return !restored || restored.remains(item);
    });
    const count = Math.min(20, review.omitted.length);
    const after = Math.min(20, review.errors.length) + count;
    report.examples.splice(after, 0, ...examples.slice(0, 20 - count));
  }
  intent.redirect_report = report;
}

function liveTable(core: PublisherCore, code: CompilationCode, acceptTable: AcceptTable) {
  const { store } = core;
  async function prepareLive(
    intent: PublishIntent,
    sr: SiteReleaseRecord,
    live: LiveState,
    entries: Entries,
    migration?: SiteReleaseRecord,
  ): Promise<ReadonlyMap<string, StoredRule>> {
    if (sr.operation.kind === 'rollback_full') return rollbackRedirects(core, sr, intent, live, acceptTable);
    const selected = intent.redirect_selection;
    const current = live.sr.redirects?.digest ?? null;
    if (selected && current !== selected.base && current !== (selected.manifest?.digest ?? null)) {
      if (onlyRedirects(intent)) conflict();
      reportFallback(intent, 'Kept live redirects because they changed since review.');
      delete intent.redirect_selection;
      return prepareLive(intent, sr, live, entries);
    }
    if (selected && !selected.manifest) {
      if (confirmed(intent, [])) return new Map();
      return prepareLive(intent, sr, live, entries);
    }
    const source = selected ? { redirects: selected.manifest! } : (migration ?? live.sr);
    const prefix = selected || migration ? PREVIEW_PREFIX : '';
    if (source.redirects === undefined) return new Map();
    if (!prefix && (await reusable(core, code, prefix, live.sr, sr, live.cr.entries, entries))) {
      await acceptTable(intent, live.sr, source.redirects, []);
      sr.redirects = source.redirects;
      return new Map();
    }
    const paths = await pagePaths(code, sr, entries);
    const table = await selectedTable(core, intent, live, prefix, source);
    if (!table) return prepareLive(intent, sr, live, entries);
    const { previous, waiting } = table;
    if (!previous) return new Map();
    const restored = restoreTable(
      previous.rules.values(),
      waiting,
      live.cr.entries,
      intent.pages,
      paths,
      previous.rules.suppressed,
    );
    const review = restored?.review ?? recheckRedirects(previous.rules.values(), paths, previous.rules.suppressed);
    reportLive(core, intent, review, restored);
    if (restored && !restored.build) {
      delete intent.redirect_selection;
      reportFallback(intent, 'Kept live redirects. Correct the table for the pages left on live.');
      return prepareLive(intent, sr, live, entries);
    }
    if (!confirmed(intent, review.omitted, restored?.build?.manifest.digest)) {
      return prepareLive(intent, sr, live, entries);
    }
    const build = restored?.build ?? (review.omitted.length ? buildRedirectObject(review) : previous);
    if (!build) return new Map();
    if (!(await acceptTable(intent, live.sr, build.manifest, review.rules))) {
      if (!prefix) throw new PublishError('PUBLISH_REDIRECTS_UNSUPPORTED', intent.redirect_report!.message!);
      delete intent.redirect_selection;
      return prepareLive(intent, sr, live, entries);
    }
    if (selected?.occupied) selected.occupied.result = build.manifest.digest;
    if (prefix || build !== previous) Object.assign(sr, await storeRedirects(store, '', build));
    else sr.redirects = previous.manifest;
    if (build === previous) return previous.rules;
    return new Map(review.rules.map((rule) => [rule.source, rule]));
  }

  return prepareLive;
}

function liveSteps(core: PublisherCore, code: CompilationCode, acceptTable: AcceptTable) {
  const { store } = core;
  const prepareLive = liveTable(core, code, acceptTable);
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

  const { acceptTable, requireRedirectDelivery, reportKnownIssue } = activationSteps(core, settings);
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
