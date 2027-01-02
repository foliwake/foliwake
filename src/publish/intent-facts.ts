// The two forms of a stored intent. A whole one (PublishIntent) has everything its operation needs while it is open,
// and only a whole one may be recovered, sent again or saved. Of an old operation the long lists may be gone
// (`operations.details_removed_at` says since when); what is left are its facts. Whoever reads a finished operation
// takes the facts, which both forms have: the types do not let it read a list, or save what it has.
import type { OperationRow } from './db-rows.js';
import type { PublishIntent } from './db.js';
import { PublishError } from './errors.js';

/**
 * Every field: a `fact` stays for as long as the operation, a `list` is read only by the operation itself while it is
 * open, or by its recovery. A new field does not compile until somebody decides which it is.
 */
export const INTENT_FIELDS = {
  operation_id: 'fact',
  kind: 'fact',
  site: 'fact',
  channel: 'fact',
  requested_by: 'fact',
  pages: 'fact',
  selected: 'list',
  base: 'fact',
  target: 'fact',
  rebase_count: 'fact',
  invalidation: 'fact',
  rollback_to: 'fact',
  expect_live: 'fact',
  init: 'fact',
  state: 'fact',
  created_at: 'fact',
  message: 'fact',
  error_code: 'fact',
  cas_body: 'fact',
  committed_at: 'fact',
  snapshot: 'list',
  code_release: 'fact',
  source_revision: 'fact',
  source_repository: 'fact',
  rollback_site_release: 'fact',
  deploy_sequence: 'fact',
  code_sequence: 'fact',
  live_base: 'fact',
  skipped: 'fact',
  skipped_problems: 'fact',
  created: 'fact',
  reconciled_through: 'fact',
  unexplained: 'fact',
  inputs: 'fact',
  expect: 'fact',
  compilation_code_release: 'fact',
  compilation_policy: 'fact',
  preview_code: 'fact',
  block_warnings: 'fact',
  record_gate: 'fact',
  linked_files: 'list',
  collections: 'fact',
  lookups: 'fact',
  lookup_notes: 'fact',
  lookup_base: 'fact',
  lookup_objects: 'list',
  withdrawal: 'fact',
  keeps_live_lookups: 'fact',
  refresh_redirects: 'fact',
  changes_redirects: 'fact',
  previous_redirects: 'fact',
  redirect_activation: 'fact',
  redirect_urls: 'list',
  redirect_base: 'fact',
  redirect_requested: 'fact',
  redirect_omissions: 'fact',
  redirect_omissions_digest: 'fact',
  redirect_occupied_digest: 'fact',
  redirect_report: 'fact',
  redirect_selection: 'fact',
  preview_mode: 'fact',
  source_pages: 'fact',
  preview_pinned_base: 'fact',
  bound_pages: 'fact',
  kept_newer: 'fact',
  dialect_basis: 'list',
  migration: 'fact',
  preview_selected: 'list',
  // Who prepared a kept page: nothing else can tell it later.
  retained: 'fact',
  dropped: 'fact',
  unpreview: 'fact',
  live_origin: 'fact',
  sitemap_manifest: 'fact',
  sitemap_report: 'fact',
  language_report: 'fact',
  precommit: 'fact',
} as const satisfies Record<keyof PublishIntent, 'fact' | 'list'>;

type Fields = typeof INTENT_FIELDS;
export type IntentListField = { [K in keyof Fields]: Fields[K] extends 'list' ? K : never }[keyof Fields];

/** A stored intent, whole or not. */
export type IntentFacts = Omit<PublishIntent, IntentListField> & {
  /** When its lists were removed; absent while it is whole. */
  details_removed_at?: string;
};

/** The same as read from a database of any age: every value is still to be checked. */
export type StoredFacts = { readonly [K in keyof IntentFacts]?: unknown };

/** The facts in a stored intent, for the readers that open the database by themselves; null: not an object. */
export function storedFacts(text: unknown): StoredFacts | null {
  const intent: unknown = JSON.parse(String(text));
  return typeof intent === 'object' && intent !== null && !Array.isArray(intent) ? (intent as StoredFacts) : null;
}

/** The body as this engine wrote it, without the fields that columns hold. */
export const parseIntentFacts = (text: string): IntentFacts => JSON.parse(text) as IntentFacts;

type StoredIntent = Pick<OperationRow, 'operation_id' | 'intent' | 'details_removed_at'>;

export function removedDetails(operationId: string, removedAt: string): PublishError {
  const what = `The details of operation ${operationId} were removed on ${removedAt}`;
  return new PublishError('OPERATION_DETAILS_REMOVED', `${what}: it cannot be recovered or changed any more.`);
}

/** The whole body, for recovery and for what is saved again; OPERATION_DETAILS_REMOVED when its lists are gone. */
export function parseWholeIntent({ operation_id: id, intent, details_removed_at: removedAt }: StoredIntent) {
  if (removedAt !== null) throw removedDetails(id, removedAt);
  return JSON.parse(intent) as PublishIntent; // our own JSON.stringify(intent) (db-intents.ts)
}

type WithColumns<T> = T & Pick<PublishIntent, 'state' | 'created_at' | 'message'>;

function withColumns<T extends object>(body: T, { state, created_at, message }: OperationRow): WithColumns<T> {
  return Object.assign(body, { state, created_at, message });
}

export const wholeIntentOf = (row: OperationRow): PublishIntent => withColumns(parseWholeIntent(row), row);

export function intentFactsOf(row: OperationRow): IntentFacts {
  const facts: IntentFacts = withColumns(parseIntentFacts(row.intent), row);
  return row.details_removed_at === null ? facts : { ...facts, details_removed_at: row.details_removed_at };
}
