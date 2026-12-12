// Google Docs documents of a google-drive-markdown scan (`docs: read`), as listed items: no download at
// discovery (the document is read by readPage, doc-page.ts), the Drive `version` as the revision, and a
// content fingerprint from the listing. A document and a Markdown file (or two documents) that claim one
// page file are an error of every claimant (CONTENT_PATH_DUPLICATE): no silent winner.
import { createHash } from 'node:crypto';

import { MAX_PATH } from '../policy.js';
import type { PageItem } from '../read-markdown.js';
import type { SafeText } from '../safe-text.js';
import type { Session } from '../session.js';
import type { Entry } from '../tree.js';
import * as docErrors from './doc-errors.js';

/** Changes whenever the Markdown a document is converted to changes (part of every document fingerprint). */
export const DOC_READER = 'gdm-doc-2';

/** How messages name a document: its Drive path with its own name, and its file ID. */
export const docLabel = ({ safe }: { safe: SafeText }, entry: Entry) =>
  `Google Docs document ${safe.shownPath(entry.shown ?? entry.path, entry.id)} (file id ${entry.id})`;

/** The listed item of a document: its native ID is its Drive file ID (`docs: read` needs file-ID identity). */
export function docItem(session: Session, entry: Entry, index: number): PageItem {
  const { safe } = session;
  const shown = entry.shown ?? entry.path;
  const label = docLabel(session, entry);
  const drivePath = safe.drivePath(shown);
  const file = safe.shownPath(shown, entry.id) === drivePath ? drivePath : '';
  const nativeId = safe.leaks(entry.id) ? `file:secret-name-${index}` : entry.id;
  const item = { nativeId, path: entry.path, file, label, revision: entry.revision, bytes: null, doc: entry };
  return { ...item, problem: docProblem(safe, entry, file, label) };
}

/** Why a listed document cannot be read, or null. */
function docProblem(safe: SafeText, entry: Entry, file: string, label: string) {
  if (entry.secretName || file === '') return docErrors.secretDocName(label);
  if (file.length > MAX_PATH || safe.drivePath(entry.path).length > MAX_PATH) return docErrors.docPathTooLong(MAX_PATH);
  if (entry.revision === null) return docErrors.docWithoutVersion(label);
  return null;
}

/**
 * One error item per claimant of a page file shared by a document and a Markdown file (or two documents).
 * `collisions`: page path → every claimant, in listing order.
 */
export function collidedItems(session: Session, collisions: Map<string, Entry[]>): PageItem[] {
  const items: PageItem[] = [];
  for (const [path, claimants] of collisions) {
    const named = claimants.map((entry) => claimantText(session, entry));
    const shownPath = session.safe.shownPath(path);
    for (const entry of claimants) {
      const item = entry.kind === 'doc' ? docItem(session, entry, items.length) : fileItem(session, entry);
      items.push({ ...item, bytes: null, problem: docErrors.pathClaimed(shownPath, named) });
    }
  }
  return items;
}

/** How the error of a claimant names it: kind, shown path and modified time. */
function claimantText(session: Session, entry: Entry) {
  const what =
    entry.kind === 'doc' ? docLabel(session, entry) : `Markdown file ${session.safe.shownPath(entry.path, entry.id)}`;
  return `${what}, modified ${entry.modifiedTime ?? 'at an unknown time'}`;
}

/** The item of a Markdown file that claims a document's page file: named by its Drive file ID (file-ID identity). */
function fileItem({ safe }: Session, entry: Entry): PageItem {
  const label = safe.shownPath(entry.path, entry.id);
  const file = label === safe.drivePath(entry.path) ? label : '';
  return { nativeId: entry.id, path: entry.path, file, label, revision: entry.revision, bytes: null, problem: null };
}

/**
 * The content fingerprint of a listed document: what readPage uses for it, from this scan's listing (its
 * path, file ID, Drive version, how it is shown, the limits and the reader's version). Its images are part of
 * the document (a new image is a new version). Null when the item is an error or its native ID is not unique.
 * `sameId`: items listed with this item's native ID.
 */
export function docFingerprint(
  item: PageItem,
  sameId: number,
  limits: { maxPageBytes: number; maxMediaBytes: number },
) {
  const entry = item.doc;
  if (!entry || item.problem || sameId !== 1) return null;
  const facts = [
    DOC_READER,
    item.path,
    item.file,
    item.label,
    entry.id,
    entry.version,
    limits.maxPageBytes,
    limits.maxMediaBytes,
  ];
  return `${DOC_READER}:${createHash('sha256').update(JSON.stringify(facts)).digest('hex')}`;
}
