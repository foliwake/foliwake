// The documents of collections in the check of waiting edits (sources/pending.ts): the fingerprints the source lists
// now, compared with those the selected snapshot was made with. No document is read, so every connector can be asked.
import type { CheckedSession } from '../sources/checked-session.js';
import { JobFailure } from '../sources/job-errors.js';
import type { CollectionDocumentItem } from '../sources/plugin-api.js';
import type { JobContext } from '../sources/sync-job.js';
import { listDocuments } from './document-listing.js';
import type { DocumentSnapshot } from './document-snapshot.js';
import type { TableChangeKind } from './pending-tables.js';

/** Root → its documents now, by path; null: it could not be listed. */
export type ListedDocuments = ReadonlyMap<string, CollectionDocumentItem[] | null>;

/** The roots the site's code reads from this source (`job.documents`), as the scan has them. */
export async function listWaitingDocuments(job: JobContext, session: CheckedSession, scanId: string) {
  const listed = new Map<string, CollectionDocumentItem[] | null>();
  const readable = session.has('listCollectionDocuments');
  for (const [root, definitions] of job.documents?.roots ?? []) {
    // A sync leaves it out too: other code than live reads it, and the connector cannot.
    if (!readable && definitions.every((each) => each.optional)) continue;
    const documents = async () => listDocuments({ job, session, scanId, budget: 'job' }, root);
    const now = await (readable ? documents() : Promise.resolve(null)).catch((error: unknown) => {
      if (!(error instanceof JobFailure) || job.controller.signal.aborted) throw error;
      return null;
    });
    listed.set(root, now);
  }
  return listed;
}

/** What the selected snapshot has: its documents, and the fingerprints they were listed with. */
export interface KeptDocuments {
  files: DocumentSnapshot;
  fingerprints: Readonly<Record<string, Readonly<Record<string, string>>>>;
}

interface DocumentChange {
  path: string;
  kind: TableChangeKind;
}

function changesBelow(root: string, now: readonly CollectionDocumentItem[], kept: KeptDocuments): DocumentChange[] {
  const files = kept.files[root] ?? {};
  const known = kept.fingerprints[root] ?? {};
  const names = new Set(now.map(({ path }) => path.slice(root.length + 1)));
  const gone = Object.keys(files).filter((name) => !names.has(name));
  const removed = gone.map((name) => ({ path: `${root}/${name}`, kind: 'removed' as const }));
  const changed = now.flatMap(({ path, fingerprint }): DocumentChange[] => {
    const name = path.slice(root.length + 1);
    if (!Object.hasOwn(files, name)) return [{ path, kind: 'new' }];
    if (fingerprint === null || known[name] === undefined) return [{ path, kind: 'unknown' }];
    return fingerprint === known[name] ? [] : [{ path, kind: 'changed' }];
  });
  return [...changed, ...removed];
}

/** The documents that differ from those the snapshot keeps; a root that cannot be compared is one unknown entry. */
export function documentChanges(listed: ListedDocuments, kept: KeptDocuments): DocumentChange[] {
  return [...listed].flatMap(([root, now]) =>
    now === null ? [{ path: root, kind: 'unknown' as const }] : changesBelow(root, now, kept),
  );
}
