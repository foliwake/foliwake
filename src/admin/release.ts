// `GET /api/sites/:id/release`: what the dashboard needs to review
// and publish — the current preview (its release ID, pages and the source
// snapshots it was built from), live, the selected snapshots now, and per
// page whether the preview differs from live. Reads only: fixed keys of the
// site's bucket (refs and the release records they name), the site's state
// database opened read-only, and the sources' selection files. Only on
// explicit request (never on a timer). The `expect` it returns is what the
// dashboard sends back with a publication.
//
// Preview & publish redesign: per page also its title, status (incl. pages that are live but not
// in the current preview), old and new path, review links (or why there are
// none) and the problem from the last preview attempt; per site the last
// preview attempt (outcome and step), the reasons a publication would be
// refused now (with their evidence) and the link mode. Links never carry a
// credential (src/sites/urls.ts).
import { existsSync } from 'node:fs';

import { durableDeliveryState } from '../operations/delivery.js';
import { type SourceInputs, readSourceInputs, sameInputs } from '../operations/source-inputs.js';
import { assertCredentials, type Site } from '../sites/config.js';
import { readIdentityFile } from '../sources/identity.js';
import type { Store } from '../store/types.js';
import { type RawRecordResult, type SiteReleaseId, type ContentReleaseId, createRawReader } from '@foliwake/versioned-repository/foliwake-records';
import { type LinkMode, joinPageUrl, siteLinks } from '../sites/urls.js';
import { abortableStore, describeFailure } from './checks.js';
import { isObject } from './config-file.js';
import { withoutPaths } from '../shared/without-paths.js';
import { type Problem, problemOf } from '../shared/problems.js';
import type { SkippedPage } from '../publish/db.js';
import { type Job, type ProgressStepId } from './operations.js';
import type { PendingRefreshes } from './refresh-retry.js';

export interface Entry {
  page_id: string;
  body: string;
  metadata: unknown;
  media: string[];
  /** Digest of the page's source: equal on both channels when the text is the same (null: not recorded). */
  source_digest: string | null;
}

export interface Channel {
  release: string;
  generation: number;
  at: string;
  /** The code release the channel's site release renders with. */
  code: string | null;
  /** The operation that committed the ref (live: its cache refresh is looked up in the state database). */
  operation: string | null;
  entries: Map<string, { path: string; entry: Entry }>;
  /** Preview: `migration` when every page was rebuilt against its code (new code waiting while that code is not live). */
  update?: 'selected' | 'migration' | null;
}

// A record through the raw reader (one GET; StoreError propagates): null when missing; the
// original SyntaxError is rethrown (its message reaches API responses, as before).
async function readJson(read: Promise<RawRecordResult>): Promise<unknown> {
  const result = await read;
  if (result.status === 'missing') return null;
  if (result.status === 'invalid-json') throw result.error;
  return result.value;
}

export async function channel(store: Store, name: 'live' | 'preview'): Promise<Channel | null> {
  const prefix = name === 'preview' ? 'preview/' : '';
  const reader = createRawReader(store);
  const ref = await readJson(reader.readRefRecord(name));
  if (!isObject(ref) || typeof ref.site_release !== 'string') return null;
  // IDs are not validated here (as before): the strings go into the keys as they are.
  const sr = await readJson(reader.readSiteReleaseRecord(name, ref.site_release as SiteReleaseId));
  const cr = isObject(sr) && typeof sr.content_release === 'string' ? await readJson(reader.readContentReleaseRecord(name, sr.content_release as ContentReleaseId)) : null;
  if (!isObject(cr) || !isObject(cr.entries)) throw new Error(`the release records of ${name} are unreadable`);
  const entries = new Map<string, { path: string; entry: Entry }>();
  for (const [pagePath, raw] of Object.entries(cr.entries)) {
    if (!isObject(raw) || typeof raw.page_id !== 'string') continue;
    const media = Array.isArray(raw.media) ? raw.media.filter((m): m is string => typeof m === 'string').map((m) => (m.startsWith(prefix) ? m.slice(prefix.length) : m)) : [];
    entries.set(raw.page_id, { path: pagePath, entry: { page_id: raw.page_id, body: String(raw.body), metadata: raw.metadata ?? null, media, source_digest: typeof raw.source_digest === 'string' ? raw.source_digest : null } });
  }
  const code = isObject(sr) && typeof sr.code_release === 'string' ? sr.code_release : null;
  const update = isObject(sr) && (sr.preview_update === 'selected' || sr.preview_update === 'migration') ? sr.preview_update : null;
  return { release: ref.site_release, generation: typeof ref.generation === 'number' ? ref.generation : 0, at: typeof ref.committed_at === 'string' ? ref.committed_at : '', code, operation: typeof ref.operation === 'string' ? ref.operation : null, entries, update };
}

export const sameEntry = (a: Entry, b: Entry): boolean => a.body === b.body && JSON.stringify(a.metadata) === JSON.stringify(b.metadata) && JSON.stringify(a.media) === JSON.stringify(b.media);

const titleOf = (entry: Entry | undefined): string | null => {
  const title = isObject(entry?.metadata) ? entry.metadata.title : null;
  return typeof title === 'string' && title.trim() ? title.trim() : null;
};

export interface RecordedPreview {
  pages: string[];
  inputs: SourceInputs | null;
  /** Pages the preview operation omitted (page IDs or source files); see LEFT_OUT for what is known. */
  skipped: string[];
  /** Why each was omitted (recorded since 2026-11-16; [] for older previews). */
  skippedProblems: SkippedPage[];
}

/** The preview operation recorded in the site's state database (read-only open): its pages and source snapshots. */
export async function recordedPreview(dbPath: string, siteRelease: string): Promise<RecordedPreview | null> {
  if (!existsSync(dbPath)) return null;
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 5000;');
    const hasTable = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'operations'").get();
    if (!hasTable) return null;
    const rows = db.prepare("SELECT intent FROM operations WHERE kind = 'preview' AND state IN ('committed', 'invalidation_pending', 'done') ORDER BY created_at DESC, rowid DESC").all();
    for (const row of rows) {
      const intent: unknown = JSON.parse(String((row as { intent: unknown }).intent));
      if (!isObject(intent) || !isObject(intent.target) || intent.target.site_release !== siteRelease) continue;
      const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((p): p is string => typeof p === 'string') : []);
      const skippedProblems = Array.isArray(intent.skipped_problems) ? (intent.skipped_problems.filter(isObject) as unknown as SkippedPage[]) : [];
      return { pages: strings(intent.pages), inputs: isObject(intent.inputs) ? (intent.inputs as SourceInputs) : null, skipped: strings(intent.skipped), skippedProblems };
    }
    return null;
  } finally {
    db.close();
  }
}

/** The newest preview operation of the state database (any state): what the CLI or any admin process last tried. */
async function latestRecordedAttempt(dbPath: string): Promise<{ state: string; createdAt: string; code: string | null; message: string | null; release: string | null } | null> {
  if (!existsSync(dbPath)) return null;
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 5000;');
    const hasTable = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'operations'").get();
    if (!hasTable) return null;
    const row = db.prepare("SELECT state, intent, created_at, message FROM operations WHERE kind = 'preview' ORDER BY created_at DESC, rowid DESC LIMIT 1").get() as { state: unknown; intent: unknown; created_at: unknown; message: unknown } | undefined;
    if (!row) return null;
    const intent: unknown = JSON.parse(String(row.intent));
    return {
      state: String(row.state),
      createdAt: String(row.created_at),
      code: isObject(intent) && typeof intent.error_code === 'string' ? intent.error_code : null,
      message: typeof row.message === 'string' ? row.message : null,
      release: isObject(intent) && isObject(intent.target) && typeof intent.target.site_release === 'string' ? intent.target.site_release : null,
    };
  } finally {
    db.close();
  }
}

/**
 * W3: the cache refresh of the live release, from the durable state (survives a closed browser and an
 * admin restart). `pending`: committed, the final refresh is not acknowledged yet (visitors may briefly
 * see the previous version); `complete`: acknowledged; `not_required`: committed with no cache
 * configured; `unknown`: the operation is not in this state database (another installation, a
 * restored database) — never presented as delivered.
 */
export interface LiveDelivery {
  operation: string | null;
  state: 'pending' | 'complete' | 'not_required' | 'unknown';
  /** Refresh rows of that operation still pending. */
  pending: number;
  /** The last purge error of those rows (paths removed), if any. */
  lastError: string | null;
  /** When the final refresh is due (pending only). */
  finalDueAt: string | null;
  /** Refresh rows of any operation still pending in this state database. */
  pendingAll: number;
}

export async function liveDelivery(dbPath: string, operationId: string | null, site: Site): Promise<LiveDelivery> {
  const unknown: LiveDelivery = { operation: operationId, state: 'unknown', pending: 0, lastError: null, finalDueAt: null, pendingAll: 0 };
  if (!operationId || !existsSync(dbPath)) return unknown;
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 5000;');
    const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => String((r as { name: unknown }).name)));
    if (!tables.has('operations') || !tables.has('invalidations')) return unknown;
    const pendingAll = Number((db.prepare("SELECT COUNT(*) AS n FROM invalidations WHERE state = 'pending'").get() as { n: unknown }).n);
    const row = db.prepare('SELECT state, intent FROM operations WHERE operation_id = ?').get(operationId) as { state: unknown; intent: unknown } | undefined;
    if (!row) return { ...unknown, pendingAll };
    const rows = db.prepare("SELECT phase, due_at, last_error FROM invalidations WHERE operation_id = ? AND state = 'pending' ORDER BY id").all(operationId) as Array<{ phase: unknown; due_at: unknown; last_error: unknown }>;
    const intent: unknown = JSON.parse(String(row.intent));
    const invalidation = isObject(intent) && isObject(intent.invalidation) ? intent.invalidation.state : null;
    const final = rows.find((r) => r.phase === 'final');
    const failed = rows.find((r) => typeof r.last_error === 'string' && r.last_error !== '');
    const base = { operation: operationId, pending: rows.length, lastError: failed ? withoutPaths(String(failed.last_error), site) : null, finalDueAt: final && Number.isFinite(Number(final.due_at)) ? new Date(Number(final.due_at)).toISOString() : null, pendingAll };
    return { ...base, state: durableDeliveryState({ state: String(row.state), invalidation: typeof invalidation === 'string' ? invalidation : null }, rows.length) };
  } finally {
    db.close();
  }
}

/** The cache refreshes pending in a state database, for the refresh queue (refresh-retry.ts). */
export async function pendingRefreshes(dbPath: string): Promise<PendingRefreshes> {
  const nothing: PendingRefreshes = { count: 0, oldestQueuedAt: null, lastError: null };
  if (!existsSync(dbPath)) return nothing;
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 5000;');
    const hasTable = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'invalidations'").get() !== undefined;
    if (!hasTable) return nothing;
    // A row's due time moves with each retry; its operation's creation time does not.
    const rows = db.prepare(`
      SELECT invalidations.last_error AS last_error, operations.created_at AS created_at
      FROM invalidations LEFT JOIN operations ON operations.operation_id = invalidations.operation_id
      WHERE invalidations.state = 'pending'
      ORDER BY invalidations.id
    `).all() as Array<{ last_error: string | null; created_at: string | null }>;
    if (rows.length === 0) return nothing;
    const queuedAt = rows.map((row) => Date.parse(row.created_at ?? '')).filter((time) => !Number.isNaN(time));
    return {
      count: rows.length,
      oldestQueuedAt: queuedAt.length > 0 ? Math.min(...queuedAt) : null,
      lastError: rows.find((row) => row.last_error)?.last_error ?? null,
    };
  } finally {
    db.close();
  }
}

/** Publication status of a page (§2.1). */
export type PageStatus = 'new' | 'changed' | 'moved' | 'same' | 'live-only';

/** The last attempt to prepare the preview (§2.2): never presented as the current preview unless it produced it. */
export interface PreviewAttempt {
  at: string;
  outcome: 'running' | 'succeeded' | 'failed' | 'cancelled';
  /** The step it reached (running) or failed at; null when not known. */
  step: ProgressStepId | null;
  code: string | null;
  /** The engine's whole reason, for support ("Details for support"). */
  message: string;
  /** What stopped it, for authors: every problem, grouped by the client; [] when none is known (then `message` says why). */
  problems: Problem[];
  /** The preview release it produced (succeeded). */
  release: string | null;
  /** `dashboard`: a job of this admin process; `recorded`: the state database (CLI or another admin process). */
  origin: 'dashboard' | 'recorded';
}

/** A reason a publication would be refused now, with the evidence the server has (§5). */
export interface BlockedReason {
  code: 'NO_PREVIEW' | 'PREVIEW_RUNNING' | 'PUBLISH_RUNNING' | 'SNAPSHOT_CHANGED' | 'CODE_CHANGED' | 'PREVIEW_UNVERIFIED';
  message: string;
  /** What resolves it. */
  action: string;
  evidence: Record<string, string | null>;
}

/** A page the preview left out, as the dashboard lists it: file, page facts and its problems. */
export interface OmittedPage {
  pageId: string | null;
  file: string;
  title: string | null;
  lang: string | null;
  path: string | null;
  problems: Problem[];
}

function omittedPages(pages: readonly SkippedPage[], site: Site): OmittedPage[] {
  const text = (value: string | null): string | null => (value === null ? null : withoutPaths(value, site));
  return pages.map((page) => {
    const facts = { title: page.title ?? null, lang: page.lang ?? null, path: page.path ?? null };
    const diagnostics = Array.isArray(page.diagnostics) ? page.diagnostics : [];
    const problems = diagnostics.length
      ? diagnostics.map((d) => problemOf({ code: d.code, severity: d.severity, file: page.file, line: d.line, message: d.message, fix: d.fix, page: facts }))
      : [problemOf({ code: 'PAGE_LEFT_OUT', severity: 'error', file: page.file, message: 'This page was left out of the preview.', fix: page.page === null ? 'Give the file an `id` in its front matter.' : null, page: facts })];
    return { pageId: page.page ?? null, file: page.file, ...facts, problems: problems.map((p) => ({ ...p, message: withoutPaths(p.message, site), hint: text(p.hint), details: text(p.details) })) };
  });
}

const FAILED_STATES = new Set(['failed', 'conflict', 'superseded']);

function lastAttempt(jobs: readonly Job[], recorded: Awaited<ReturnType<typeof latestRecordedAttempt>>, site: Site): PreviewAttempt | null {
  const job = jobs.filter((j) => j.kind === 'preview').sort((a, b) => (a.startedAt < b.startedAt ? 1 : -1))[0] ?? null;
  // The job covers the recorded operation it started (it ends after it); a newer recorded one is someone else's.
  const jobWins = job && (!recorded || (job.finishedAt ?? '￿') >= recorded.createdAt);
  if (job && jobWins) {
    const failedStep = job.progress.find((s) => s.state === 'failed')?.id ?? null;
    return {
      at: job.finishedAt ?? job.startedAt,
      outcome: job.state,
      step: job.state === 'running' ? (job.progress.at(-1)?.id ?? null) : failedStep,
      code: job.code,
      message: job.message,
      problems: job.problems ?? [],
      release: job.state === 'succeeded' ? (job.result?.siteRelease ?? null) : null,
      origin: 'dashboard',
    };
  }
  if (!recorded) return null;
  const failed = FAILED_STATES.has(recorded.state);
  const committed = ['committed', 'invalidation_pending', 'done'].includes(recorded.state);
  return {
    at: recorded.createdAt,
    outcome: failed ? 'failed' : committed || recorded.state === 'noop' ? 'succeeded' : 'running',
    step: failed ? (recorded.code === 'PUBLISH_CONTENT_INVALID' ? 'checking' : 'preparing') : null,
    code: failed ? recorded.code : null,
    message: withoutPaths(recorded.message ?? recorded.state, site),
    problems: [],
    release: committed ? recorded.release : null,
    origin: 'recorded',
  };
}

export async function siteRelease(site: Site, { signal, timeoutMs, jobs = [] }: { signal: AbortSignal; timeoutMs: number; jobs?: readonly Job[] }) {
  const selections = await readSourceInputs(site).catch(() => ({}) as SourceInputs);
  const identity = await readIdentityFile(site.dbPath, site.id).catch(() => null);
  const sourceOf = new Map((identity?.bindings ?? []).map((b) => [b.page_id, b.source]));
  const single = site.sources.length === 1 ? site.sources[0].id : null;
  const links = siteLinks(site);
  const linkInfo = { mode: links.mode as LinkMode, preview: { base: links.preview.base, origin: links.preview.origin, missing: links.preview.missing }, live: { base: links.live.base, origin: links.live.origin, missing: links.live.missing }, previewPasswordConfigured: Boolean(site.previewTokenEnv) };
  if (site.missingCredentials.length) return { available: false as const, reason: `Credential variable(s) ${site.missingCredentials.join(', ')} not set on the server; the bucket was not read.`, selections, links: linkInfo };
  assertCredentials({ file: '' }, site);
  const store = abortableStore(site.store, signal, timeoutMs);
  let live: Channel | null;
  let preview: Channel | null;
  try {
    live = await channel(store, 'live');
    preview = await channel(store, 'preview');
  } catch (error) {
    if (signal.aborted) return { available: false as const, reason: `The bucket did not answer within ${timeoutMs} ms; the reads were stopped.`, selections, links: linkInfo };
    return { available: false as const, reason: describeFailure(error), selections, links: linkInfo };
  }
  const recorded = preview ? await recordedPreview(site.dbPath, preview.release).catch(() => null) : null;
  const delivery = live ? await liveDelivery(site.dbPath, live.operation, site).catch((): LiveDelivery => ({ operation: live.operation, state: 'unknown', pending: 0, lastError: null, finalDueAt: null, pendingAll: 0 })) : null;
  const attempt = lastAttempt(jobs, await latestRecordedAttempt(site.dbPath).catch(() => null), site);
  // §2.2: problems of the last attempt. A failed attempt left the older preview in place: its problem is shown
  // once, above the list. The current preview's attempt may have left pages out (content errors).
  const lastIsCurrent = attempt === null || (attempt.outcome === 'succeeded' && (attempt.release === null || attempt.release === preview?.release));
  const skipped = new Set(lastIsCurrent ? (recorded?.skipped ?? []) : []);
  // The engine records only which pages it omitted (`intent.skipped`, src/publish/index.ts pinAndPrepare: no id,
  // no rendered body, or an error diagnostic) — not why, so no reason is claimed here.
  const LEFT_OUT = 'This page was omitted from the latest preview update.';
  const pageLink = (base: string | null, pagePath: string | null): string | null => (base && pagePath ? joinPageUrl(base, pagePath) : null);
  // New code waits in preview (src/publish/pending-code.ts): its pages render with code live does not
  // run, so a page differs from live by its text (source and path), and publishing builds it on live code.
  const pendingCode = live !== null && preview !== null && preview.update === 'migration' && preview.code !== null && preview.code !== live.code ? preview.code : null;
  const sameText = (a: { path: string; entry: Entry }, b: { path: string; entry: Entry }) => a.path === b.path && a.entry.source_digest !== null && a.entry.source_digest === b.entry.source_digest;
  const pages: Array<{
    pageId: string;
    title: string | null;
    path: string;
    previewPath: string | null;
    livePath: string | null;
    state: PageStatus;
    selectable: boolean;
    source: string | null;
    previewed: boolean | null;
    links: { preview: string | null; live: string | null };
    problem: string | null;
  }> = [];
  for (const { path, entry } of preview?.entries.values() ?? []) {
    const current = live?.entries.get(entry.page_id) ?? null;
    const state: PageStatus = !current ? 'new' : current.path !== path ? 'moved' : (pendingCode ? sameText(current, { path, entry }) : sameEntry(current.entry, entry)) ? 'same' : 'changed';
    pages.push({
      pageId: entry.page_id,
      title: titleOf(entry) ?? titleOf(current?.entry),
      path,
      previewPath: path,
      livePath: current?.path ?? null,
      state,
      selectable: state !== 'same',
      source: sourceOf.get(entry.page_id) ?? single,
      previewed: recorded ? recorded.pages.includes(entry.page_id) : null,
      links: { preview: pageLink(links.preview.base, path), live: pageLink(links.live.base, current?.path ?? null) },
      problem: skipped.has(entry.page_id) ? LEFT_OUT : null,
    });
  }
  // §2.1: live, but absent from the current preview — never claimed as deleted by its source.
  if (preview) {
    for (const { path, entry } of live?.entries.values() ?? []) {
      if (preview.entries.has(entry.page_id)) continue;
      pages.push({
        pageId: entry.page_id,
        title: titleOf(entry),
        path,
        previewPath: null,
        livePath: path,
        state: 'live-only',
        selectable: false,
        source: sourceOf.get(entry.page_id) ?? single,
        previewed: null,
        links: { preview: null, live: pageLink(links.live.base, path) },
        problem: skipped.has(entry.page_id) ? LEFT_OUT : null,
      });
    }
  }
  pages.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const listed = new Set(pages.map((p) => p.pageId));
  const inputs = recorded?.inputs ?? null;
  const codeCurrent = live !== null && preview !== null && preview.code !== null && preview.code === live.code;

  // §5: reasons a publication would be refused now, only those the server can prove.
  const blocked: BlockedReason[] = [];
  const running = jobs.filter((j) => j.state === 'running');
  const previewJob = running.find((j) => j.kind === 'preview');
  if (previewJob) blocked.push({ code: 'PREVIEW_RUNNING', message: 'A preview is being prepared.', action: 'Wait until it is ready, review it, then select the pages.', evidence: { job: previewJob.id } });
  const publishJob = running.find((j) => j.kind === 'publish');
  if (publishJob) {
    // W3: a committed publication still runs until its own final cache refresh; the next one waits for it.
    blocked.push(
      publishJob.delivery?.state === 'pending'
        ? { code: 'PUBLISH_RUNNING', message: 'The previous publication is live; its cache refresh is still running.', action: 'Wait until the cache refresh is complete (about the settle delay after the commit).', evidence: { job: publishJob.id } }
        : { code: 'PUBLISH_RUNNING', message: 'A publication is in progress.', action: 'Wait until it finishes.', evidence: { job: publishJob.id } },
    );
  }
  if (!preview) blocked.push({ code: 'NO_PREVIEW', message: 'There is no preview yet.', action: 'Update the preview, then review it.', evidence: {} });
  else {
    if (inputs === null && Object.keys(selections).length > 0) {
      blocked.push({ code: 'PREVIEW_UNVERIFIED', message: 'The versions of the sources this preview was prepared from are not recorded here.', action: 'Update the preview and review it again.', evidence: { preview: preview.release } });
    }
    if (inputs !== null) {
      for (const id of [...new Set([...Object.keys(inputs), ...Object.keys(selections)])].sort()) {
        if (inputs[id]?.snapshot === selections[id]?.snapshot) continue;
        blocked.push({
          code: 'SNAPSHOT_CHANGED',
          message: `A newer version of "${id}" was fetched after this preview was prepared.`,
          action: 'Update the preview and review it again.',
          evidence: { source: id, preview: inputs[id]?.snapshot ?? null, selected: selections[id]?.snapshot ?? null },
        });
      }
    }
    if (live && !codeCurrent && !pendingCode) {
      blocked.push({ code: 'CODE_CHANGED', message: 'The site code changed after this preview was prepared.', action: 'Update the preview and review it again.', evidence: { preview: preview.code, live: live.code } });
    }
  }
  return {
    available: true as const,
    live: live ? { release: live.release, generation: live.generation, at: live.at, code: live.code, pages: live.entries.size, delivery } : null,
    preview: preview
      ? {
          release: preview.release,
          generation: preview.generation,
          at: preview.at,
          /** Pages the preview operation prepared (null: not recorded in this state database). */
          previewed: recorded?.pages ?? null,
          /** Source snapshots the preview was built from (null: not recorded here — prepare the preview again to publish). */
          inputs,
          /** The selections are still the ones the preview was built from. */
          current: inputs !== null && sameInputs(inputs, selections),
          /** The code release the preview was rendered with. */
          code: preview.code,
          /** Live runs the code the preview was rendered with; otherwise a publication is refused (PUBLISH_CODE_CHANGED), unless new code waits here. */
          codeCurrent,
          /**
           * New code waiting in this preview for its release (null: none). Publishing pages now builds them on
           * live code, which live keeps: they do not go live as previewed until the new code is released.
           */
          pendingCode,
          /** Live committed after this preview (evidence from the refs). */
          liveChangedSince: live !== null && live.at !== '' && preview.at !== '' && live.at > preview.at,
        }
      : null,
    pages,
    /** Pages the latest preview update omitted that are not listed above (never published). */
    leftOut: [...skipped].filter((id) => !listed.has(id)).map((id) => withoutPaths(id, site)),
    /**
     * Every page the latest preview update omitted, with why (its file, title, language and problems), in
     * place of page IDs; [] when none, or when the preview was prepared before reasons were recorded.
     */
    omitted: lastIsCurrent ? omittedPages(recorded?.skippedProblems ?? [], site) : [],
    /** Selected snapshots now (snapshot-mode sources). */
    selections,
    /** What a publication of this preview sends (the reviewed version). */
    expect: preview ? { preview: preview.release, sources: Object.fromEntries(Object.entries(inputs ?? {}).map(([s, i]) => [s, i.snapshot])) } : null,
    lastAttempt: attempt,
    blocked,
    links: linkInfo,
  };
}
