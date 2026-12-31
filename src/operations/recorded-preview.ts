// The preview operation the site's state database recorded for a preview release: the pages it prepared
// and the source snapshots it was built from. Read-only (the database is opened read-only); the admin's
// release view and core's Pages answers both read it.
import { existsSync } from 'node:fs';

import type { SkippedPage } from '../publish/db.js';
import { type StoredFacts, storedFacts } from '../publish/intent-facts.js';
import type { SourceInputs } from './source-inputs.js';

export interface RecordedPreview {
  /** A preview of every page on the live code; false for one of selected pages, a page taken off, or new code. */
  isFull: boolean;
  pages: string[];
  inputs: SourceInputs | null;
  /**
   * The pages of the sources that a preview of every page builds, as this one found them; the other pages of the
   * preview are those of live. Null: every page (new code, which takes no page that is in no source).
   */
  fromSources: string[] | null;
  /** Pages the preview operation omitted (page IDs or source files). */
  skipped: string[];
  /** Why each was omitted (recorded since 2026-11-16; [] for older previews). */
  skippedProblems: SkippedPage[];
}

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];

function fromSources({ preview_mode: mode, pages, source_pages: sources }: StoredFacts): string[] | null {
  if (mode === 'full') return strings(pages);
  return mode === 'selected' && Array.isArray(sources) ? strings(sources) : null;
}

function recordedOf(intent: StoredFacts): RecordedPreview {
  const problems = Array.isArray(intent.skipped_problems) ? intent.skipped_problems.filter(isObject) : [];
  return {
    isFull: intent.preview_mode === 'full',
    pages: strings(intent.pages),
    inputs: isObject(intent.inputs) ? (intent.inputs as SourceInputs) : null,
    fromSources: fromSources(intent),
    skipped: strings(intent.skipped),
    skippedProblems: problems as unknown as SkippedPage[],
  };
}

const COMMITTED_PREVIEWS =
  "SELECT intent FROM operations WHERE kind = 'preview' AND state IN ('committed', 'invalidation_pending', 'done') " +
  'ORDER BY created_at DESC, rowid DESC';

/** The preview operation recorded in the site's state database (read-only open): its pages and source snapshots. */
export async function recordedPreview(dbPath: string, siteRelease: string): Promise<RecordedPreview | null> {
  if (!existsSync(dbPath)) return null;
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 5000;');
    const hasTable = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'operations'").get();
    if (!hasTable) return null;
    for (const row of db.prepare(COMMITTED_PREVIEWS).iterate()) {
      const intent = storedFacts((row as { intent: unknown }).intent);
      if (intent && isObject(intent.target) && intent.target.site_release === siteRelease) {
        return recordedOf(intent);
      }
    }
    return null;
  } finally {
    db.close();
  }
}
