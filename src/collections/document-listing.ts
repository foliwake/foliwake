// The documents of a collection root as a source lists them: for a sync, and for the check of waiting edits.
import { isRelativeFilePath } from '@foliwake/tabular-core';

import type { CheckedSession } from '../sources/checked-session.js';
import { JobFailure } from '../sources/job-errors.js';
import type { CollectionDocumentItem } from '../sources/plugin-api.js';
import type { RequestBudget } from '../sources/request-budget.js';
import { type JobContext, operate } from '../sources/sync-job.js';
import type { Checked } from '../sources/validate.js';

export interface DocumentLimits {
  /** Documents of all collections one sync of a source reads; pages have a limit of their own. */
  maxDocuments: number;
}

/** 5,000 records, the most a collection has, in four languages. */
export const DOCUMENT_LIMITS: DocumentLimits = { maxDocuments: 20_000 };

const MAX_FINGERPRINT = 1024;

function isItem(value: unknown): value is CollectionDocumentItem {
  if (value === null || typeof value !== 'object') return false;
  const { path, fingerprint } = value as Partial<Record<keyof CollectionDocumentItem, unknown>>;
  if (typeof path !== 'string' || !isRelativeFilePath(path)) return false;
  return fingerprint === null || (typeof fingerprint === 'string' && fingerprint.length <= MAX_FINGERPRINT);
}

const isHidden = (path: string): boolean => path.split('/').some((part) => part.startsWith('.'));

function checkedListing(value: unknown, root: string): Checked<CollectionDocumentItem[]> {
  if (!Array.isArray(value)) return { ok: false, problem: 'a collection document listing must be a list' };
  const items = new Map<string, CollectionDocumentItem>();
  for (const item of value as unknown[]) {
    if (!isItem(item) || !item.path.startsWith(`${root}/`) || isHidden(item.path) || items.has(item.path)) {
      return { ok: false, problem: 'a collection document listing has an invalid, repeated or outside entry' };
    }
    items.set(item.path, { path: item.path, fingerprint: item.fingerprint });
  }
  return { ok: true, value: [...items.values()].sort((a, b) => (a.path < b.path ? -1 : 1)) };
}

/** What lists a root: a job with its session, and whose requests it spends. */
export interface DocumentLister {
  job: JobContext;
  session: CheckedSession;
  scanId: string;
  budget: RequestBudget;
}

/** The documents below `root`, by path; `before`: how many the roots listed before have. */
export async function listDocuments(
  { job, session, scanId, budget }: DocumentLister,
  root: string,
  before = 0,
): Promise<CollectionDocumentItem[]> {
  const items = await operate(
    job,
    'list',
    (op) => session.call('listCollectionDocuments', [scanId, root, op]),
    (value) => checkedListing(value, root),
    budget,
  );
  if (items.some(({ path, fingerprint }) => job.secrets.leaks(path) || job.secrets.leaks(fingerprint)))
    throw new JobFailure('SOURCE_INVALID_OUTPUT', `a listed document of ${root} contains a credential value`);
  const { maxDocuments } = job.options.documentLimits ?? DOCUMENT_LIMITS;
  const total = before + items.length;
  if (total <= maxDocuments) return items;
  const message = `with ${root} the collections of this source have ${total} documents, more than ${maxDocuments}`;
  throw new JobFailure('SOURCE_LIMIT_EXCEEDED', message, 'rejected');
}
