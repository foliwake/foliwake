// `foliwake drive stamp-ids`: makes the IDs of lesson documents `drive to-docs` uploaded before 2026-11-20
// invisible (they show `{#intro}` in slide headings and an ID column in answer rows; owner: authors never see or
// type them). For each document, run by the owner on their computer with the same OAuth client (drive.file: the
// tool reaches only the documents it created):
//   1. read it (documents.get) and convert it with the site's blocks; compile its page (before);
//   2. plan the edits (stamp-edits.ts) and apply them to a copy: it must compile to the same page, else the run
//      stops before writing anything to that document;
//   3. --apply: one batchUpdate at the revision read (ranges, then the visible IDs deleted); then, unless
//      --keep-id-column, one more that deletes the emptied ID column; read again: the page must still be the same
//      (a difference stops the run: undo it with the document's version history).
// Without --apply nothing is written (a dry run): each document's counts are printed. A rerun is safe: a document
// without visible IDs has nothing to do. Pictures are not downloaded: each gets stand-in bytes of its own, which is
// enough to see whether the page changes.
import { createHash } from 'node:crypto';

import sharp from 'sharp';

import { localReferences } from '../../content/reference-resolve.js';
import { readSiteCode } from '../../content/site-code.js';
import { type CompiledPage, type Compilation, compilePage } from './compare.js';
import { type FetchLike, type OAuthClient, SCOPE_DRIVE_FILE, authorize, batchUpdate, readDocument } from './google.js';
import { firstTabId } from './stamp.js';
import {
  type IdEdits,
  columnRequests,
  idCellsEmpty,
  idColumnTables,
  idEdits,
  idRequests,
  simulateColumns,
  simulateIds,
} from './stamp-edits.js';
import { documentVersion } from './versions.js';

type Json = Record<string, any>;

export interface StampTarget {
  id: string;
  /** what the owner knows it by (its path in the tree) */
  label: string;
}

export interface StampOptions {
  targets: (token: () => Promise<string>, fetchImpl: FetchLike) => Promise<StampTarget[]>;
  codeRoot: string;
  apply: boolean;
  keepIdColumn: boolean;
  client: OAuthClient;
  log: (line: string) => void;
  /** test seams */
  fetchImpl?: FetchLike;
  authorizeImpl?: typeof authorize;
  now?: () => number;
}

export type StampStatus = 'stamped' | 'would-stamp' | 'nothing-to-do' | 'cannot-read' | 'differs' | 'failed';

export interface StampResult {
  target: StampTarget;
  status: StampStatus;
  /** named ranges created (or to create) */
  ranges: number;
  /** visible IDs deleted (or to delete) */
  removed: number;
  /** ID columns deleted (or to delete) */
  columns: number;
  detail: string | null;
}

export interface StampReport {
  results: StampResult[];
  /** why the run stopped early (a page that would change or changed); null: it went through */
  stopped: string | null;
}

const TOKEN_MAX_AGE_MS = 50 * 60_000;

/** What compiling a document needs (shared with strip-ids.ts). */
export interface PageRun {
  compilation: Compilation;
  pictures: Map<string, Uint8Array>;
}

interface Run extends PageRun {
  options: StampOptions;
  token: () => Promise<string>;
  fetch: FetchLike;
}

/** The site's blocks and references, as both commands compile pages with them. */
export async function compilationOf(codeRoot: string): Promise<Compilation> {
  const site = await readSiteCode(codeRoot);
  if (!site.pack) throw new Error(`${codeRoot} defines no valid site blocks (components/<name>/<name>.json)`);
  return {
    pack: site.pack,
    authoringDefault: site.authoringDefault,
    references: localReferences(site.references),
    mapping: null,
    ...(site.settings.readers ? { readers: site.settings.readers } : {}),
  };
}

/** Stamps every target in turn; stops at the first page that would change. */
export async function stampIds(options: StampOptions): Promise<StampReport> {
  const compilation = await compilationOf(options.codeRoot);
  const fetch = options.fetchImpl ?? globalThis.fetch;
  const run: Run = { options, compilation, token: tokenOf(options, fetch), fetch, pictures: new Map() };
  const targets = await options.targets(run.token, fetch);
  options.log(
    `${targets.length} documents; ${options.apply ? 'their IDs are made invisible' : 'dry run, nothing is written'}.`,
  );
  const report: StampReport = { results: [], stopped: null };
  for (const [i, target] of targets.entries()) {
    const result = await stampOne(run, target);
    report.results.push(result);
    options.log(`[${i + 1}/${targets.length}] ${result.status.padEnd(13)} ${target.label} (${countsOf(result)})`);
    if (result.detail) options.log(`    ${result.detail}`);
    if (result.status === 'differs') {
      report.stopped = `${target.label}: ${result.detail}`;
      break;
    }
  }
  return report;
}

const countsOf = (r: StampResult): string => `${r.ranges} IDs, ${r.removed} visible removed, ${r.columns} ID columns`;

/** A token for drive.file, asked again before an hour has passed. */
export function tokenOf(
  options: Pick<StampOptions, 'client' | 'log' | 'now' | 'authorizeImpl'>,
  fetch: FetchLike,
): () => Promise<string> {
  let token: string | null = null;
  let since = 0;
  const now = options.now ?? Date.now;
  const show = (url: string) =>
    options.log(`Open this address, sign in as the owner of the lesson folder and allow access:\n${url}`);
  return async () => {
    if (token === null || now() - since > TOKEN_MAX_AGE_MS) {
      token = await (options.authorizeImpl ?? authorize)(options.client, SCOPE_DRIVE_FILE, show, fetch);
      since = now();
    }
    return token;
  };
}

/** One document; never throws (a failure is its result). */
async function stampOne(run: Run, target: StampTarget): Promise<StampResult> {
  const result: StampResult = { target, status: 'failed', ranges: 0, removed: 0, columns: 0, detail: null };
  try {
    await stampDocument(run, target, result);
  } catch (error) {
    result.status = 'failed';
    result.detail = error instanceof Error ? error.message : String(error);
  }
  return result;
}

/** What one document needs: its page before, the ID edits, the ID columns to delete. */
interface Plan {
  document: Json;
  before: Page;
  ids: IdEdits;
  tables: Map<Json, number[]>;
}

async function stampDocument(run: Run, target: StampTarget, result: StampResult): Promise<void> {
  const plan = await planOf(run, target);
  if ('problem' in plan) return setResult(result, 'cannot-read', plan.problem);
  const { ids, tables } = plan;
  Object.assign(result, { ranges: ids.ranges.length, removed: ids.deletes.length, columns: tables.size });
  if (ids.ranges.length === 0 && tables.size === 0) return setResult(result, 'nothing-to-do', null);
  const change = await simulatedChange(run, plan);
  if (change !== null) return setResult(result, 'differs', `nothing written: the page would change (${change})`);
  if (!run.options.apply) return setResult(result, 'would-stamp', null);
  const kept = await applyEdits(run, target, plan.document, idRequests(ids));
  setResult(result, 'stamped', kept);
  const checked = await pageOf(run, await readDocument(await run.token(), target.id, run.fetch));
  const written = changeOf(plan.before, checked);
  if (written !== null)
    setResult(result, 'differs', `the page changed (${written}); undo it in the document's version history`);
}

function setResult(result: StampResult, status: StampStatus, detail: string | null): void {
  Object.assign(result, { status, detail });
}

/** The document read, its page compiled, and the edits planned (a problem: it cannot be changed safely). */
async function planOf(run: Run, target: StampTarget): Promise<Plan | { problem: string }> {
  const document = await readDocument(await run.token(), target.id, run.fetch);
  const before = await pageOf(run, document);
  if ('problem' in before) return before;
  const content = contentOf(document);
  const ids = idEdits(content, before.ids, firstTabId(document));
  if (ids.problem !== null) return { problem: ids.problem };
  const tables = run.options.keepIdColumn ? new Map<Json, number[]>() : idColumnTables(content, before.ids);
  return { document, before, ids, tables };
}

/** How the page would change if the edits were made (applied to a copy); null: it would not. */
async function simulatedChange(run: Run, plan: Plan): Promise<string | null> {
  const withIds = simulateIds(plan.document, plan.ids);
  const simulated = run.options.keepIdColumn ? withIds : simulateColumns(withIds, plan.before.ids);
  return changeOf(plan.before, await pageOf(run, simulated));
}

/**
 * Both steps: the IDs (when any), then the emptied ID columns of the document as it is now. A refused second step
 * leaves the columns empty (the page is the same): returned as a note, and a rerun tries it again.
 */
async function applyEdits(run: Run, target: StampTarget, document: Json, requests: unknown[]): Promise<string | null> {
  if (requests.length > 0) await batchUpdate(await run.token(), target.id, requests, revisionOf(document), run.fetch);
  if (run.options.keepIdColumn) return null;
  try {
    await deleteIdColumns(run, target);
    return null;
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    return `the IDs are invisible, but the empty ID column stays: ${why}`;
  }
}

async function deleteIdColumns(run: Run, target: StampTarget): Promise<void> {
  const now = await readDocument(await run.token(), target.id, run.fetch);
  const page = await pageOf(run, now);
  if ('problem' in page) throw new Error(`after the IDs were stamped: ${page.problem}`);
  const tables = idColumnTables(contentOf(now), page.ids);
  const emptied = new Map([...tables].filter(([table, rows]) => idCellsEmpty(table, rows)));
  if (emptied.size === 0) return;
  await batchUpdate(await run.token(), target.id, columnRequests(emptied, firstTabId(now)), revisionOf(now), run.fetch);
}

export const contentOf = (document: Json): Json[] => (document.tabs?.[0]?.documentTab ?? document).body?.content ?? [];

export function revisionOf(document: Json): string {
  if (typeof document.revisionId !== 'string')
    throw new Error('Google Docs gave no revision of the document; nothing was written');
  return document.revisionId;
}

export type Page = CompiledPage & { ids: Awaited<ReturnType<typeof documentVersion>>['ids'] };

/**
 * The page a document compiles to (pictures as stand-ins), with the reader's slots; a problem: it does not convert.
 * `rewrite`: a change to the converted Markdown before it is compiled (strip-ids.ts puts old slide IDs back).
 */
export async function pageOf(
  run: PageRun,
  document: Json,
  rewrite: ((markdown: string, ids: Page['ids']) => string) | null = null,
): Promise<Page | { problem: string }> {
  const images = new Map<string, Uint8Array>();
  for (const objectId of Object.keys(contentTab(document).inlineObjects ?? {}))
    images.set(objectId, await standIn(run, objectId));
  const site = { pack: run.compilation.pack, authoringDefault: run.compilation.authoringDefault, title: 'ru' };
  const version = await documentVersion(document, images, site);
  if (version.problems.length > 0) return { problem: `the document does not convert: ${version.problems[0]}` };
  const page = rewrite === null ? version.page : rewrite(version.page, version.ids);
  return { ...(await compilePage({ ...version, page }, run.compilation)), ids: version.ids };
}

const contentTab = (document: Json): Json => document.tabs?.[0]?.documentTab ?? document;

/** A tiny picture of its own for each inline object (its colour from the object ID). */
export async function standIn(run: PageRun, objectId: string): Promise<Uint8Array> {
  const known = run.pictures.get(objectId);
  if (known) return known;
  const [r = 0, g = 0, b = 0] = createHash('sha256').update(objectId).digest();
  const bytes = new Uint8Array(
    await sharp({ create: { width: 2, height: 2, channels: 3, background: { r, g, b } } })
      .png()
      .toBuffer(),
  );
  run.pictures.set(objectId, bytes);
  return bytes;
}

/** What differs between two compilations of the same document (null: the same page). */
export function changeOf(before: Page, after: Page | { problem: string }): string | null {
  if ('problem' in after) return after.problem;
  if (before.title !== after.title) return 'its title';
  if (before.description !== after.description) return 'its description';
  if (JSON.stringify(before.fields) !== JSON.stringify(after.fields)) return 'its fields';
  if (before.body !== after.body) return `its body, ${lineChange(before.body, after.body)}`;
  if (before.errors.join('\n') !== after.errors.join('\n')) return 'its errors';
  return null;
}

/** The first line that differs, with both versions of it (shortened), so a report shows what changed. */
function lineChange(a: string, b: string): string {
  const [left, right] = [a.split('\n'), b.split('\n')];
  const found = left.findIndex((line, k) => line !== right[k]);
  const i = found < 0 ? left.length : found;
  const short = (line: string | undefined) => JSON.stringify((line ?? '(none)').slice(0, 200));
  return `from line ${i + 1}: ${short(left[i])} became ${short(right[i])}`;
}
