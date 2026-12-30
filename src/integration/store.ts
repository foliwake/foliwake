// Durable integration state: commands with idempotency keys,
// leases and the publisher intent association; immutable review targets; and
// review records (receipts). SQLite at `<state dir>/integration.db`, separate
// from the publisher database (the publisher never reads it).
//
// Write order (plan §8 crash correlation): the command → publisher intent
// association is written BEFORE any ref mutation of that intent (the
// worker writes it from the publisher's first progress event and again,
// failing the commit if it cannot, from the precommit check).
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { useWal } from '../shared/sqlite-wal.js';
import { type Row, SCHEMA, toCommand } from './store-schema.js';
import { type StoreCore, commandInserts, commandLeases, commandReads, commandUpdates } from './store-commands.js';
import { reviewRecords, reviewTargets } from './store-reviews.js';

export type CommandKind = 'update-preview' | 'confirm-review' | 'publish-reviewed';

/** Contract §7 states (update and publish share the column; `stage` is free text). */
export type CommandState =
  | 'accepted'
  | 'syncing'
  | 'preparing-preview'
  | 'preview-ready'
  | 'validating-review'
  | 'preparing'
  | 'commit-pending'
  | 'committed-refresh-pending'
  | 'succeeded'
  | 'precommit-rejected'
  | 'reconciling'
  | 'failed';

export const TERMINAL_STATES: ReadonlySet<CommandState> = new Set<CommandState>(['preview-ready', 'succeeded', 'precommit-rejected', 'failed']);

export interface PageRef {
  uuid: string;
  lang: string;
}

export interface Actor {
  uid: string;
  name: string;
}

/** §1: the structured inputs the article digest covers (bound to the snapshot at Update). */
export interface ProofInputs {
  /**
   * 2: the raw-value fields below are present (contract §3, `inputs.v: 2`); absent (v1): they are
   * not, and the proof cannot be bound to a snapshot (CANNOT_VERIFY, fail closed).
   */
  v?: 2;
  node: {
    nid: number;
    vid: number;
    langcode: string;
    status: boolean;
    alias: string | null;
    /** v2: the translation's `changed` (Unix seconds). */
    changed?: number;
    /** v2: sha256 hex of the raw UTF-8 title. */
    title_sha256?: string;
    /** v2: sha256 hex of the raw UTF-8 body value; null when the body field is empty. */
    body_sha256?: string | null;
    body_format?: string | null;
  };
  links: Array<{ uuid: string; nid: number | null; alias: string | null }>;
  /** v2 adds `file_uuid` and `alt_raw` (the media item's own stored alt; null for a file embed, whose alt is in the body). */
  media: Array<{ uuid: string | null; role: string | null; alt: string | null; file_uri: string | null; mime: string | null; sha256: string; file_uuid?: string | null; alt_raw?: string | null }>;
}

/** §10: one member of a generated list page, in display order. */
export interface ListMember {
  uuid: string;
  nid: number | null;
  vid: number;
  alias: string | null;
  title: string;
  summary_sha256: string | null;
  lead_media_sha256: string | null;
  /** v2 (list `v: 2`): raw-value fields bound to what the connector read for the list page. */
  changed?: number;
  title_sha256?: string;
  body_sha256?: string | null;
  body_format?: string | null;
  lead_file_uuid?: string | null;
  lead_alt_raw?: string | null;
}

/** §10: `GET /foliwake/v1/freshness/list/{langcode}`. */
export interface ListProof {
  protocol: string;
  kind: 'list';
  /** 2: every member carries the v2 raw-value fields. */
  v?: 2;
  langcode: string;
  members: ListMember[];
  digest: string;
  observed_at: string | null;
}

/** The proof stored for a related page; null proof: not verifiable (never selectable). */
export type RelatedProof = { kind: 'article'; uuid: string; lang: string; proof: FreshnessProof } | { kind: 'list'; lang: string; proof: ListProof };

export interface FreshnessProof {
  protocol: string;
  uuid: string;
  langcode: string;
  nid: number | null;
  eligible: boolean;
  default_revision: number | null;
  latest_revision: number | null;
  pending_draft: boolean;
  digest: string | null;
  inputs: ProofInputs | null;
  observed_at: string | null;
}

export interface TargetPage {
  uuid: string;
  lang: string;
  /** Drupal node ID from the stored freshness proof (toolbar "Edit in Drupal"). */
  nid: number | null;
  pageId: string;
  path: string;
  bodySha256: string;
}

/**
 * §10: a page whose preview output differs from live in this preview release
 * but which was not requested (a list page, a referrer, or another change of
 * the same source). Published only when explicitly selected.
 */
export interface RelatedPage {
  pageId: string;
  path: string;
  /** `list` (a generated list page), `source-changed` (its source page differs from live), `new` (not live yet). */
  reason: string;
  /** The source's native ID when known (`<uuid>:<lang>` for Drupal articles). */
  nativeId: string | null;
  bodySha256: string;
  /** Captured at Update and bound to the snapshot; null: not verifiable, so it cannot be selected (`notVerifiable` says why). */
  proof: RelatedProof | null;
  notVerifiable: string | null;
}

/** Contract §5: immutable once stored. */
export interface ReviewTarget {
  targetId: string;
  connectionId: string;
  site: string;
  previewRelease: string;
  sources: Record<string, string>;
  codeRelease: string;
  pages: TargetPage[];
  related: RelatedPage[];
  freshness: Array<{ uuid: string; lang: string; proof: FreshnessProof }>;
  /** Preview media keys of the target's pages and related pages (the review route serves only these). */
  media: string[];
  createdAt: string;
  /** The update-preview command that created it. */
  commandId: string;
}

/**
 * One page on live: its live path, the sha256 hex of its live body (for messages) and its full
 * published-entry identity `entry` (the publisher's entryDigest: page_id, body, metadata, media
 * and HTML contract); null: not on live.
 */
export type LivePage = { path: string; bodySha256: string; entry: string } | null;

/**
 * §11 (re-confirm): the live state of every page the review could publish
 * (the target's pages and its selectable related pages), read at confirm.
 * A publication compares the live state at its start and in its precommit
 * check with this and with the target: all equal to the target → no-op
 * (already published); any page equal to neither → LIVE_CHANGED.
 */
export interface ReviewLiveState {
  /** 2: pages carry the full entry identity (`entry`) and the live code release is recorded. */
  v: 2;
  /** The live site release at confirm (null: no live site yet). */
  release: string | null;
  /** The live code release at confirm (null: no live site yet). */
  codeRelease: string | null;
  pages: Record<string, LivePage>;
}

export interface ReviewRecord {
  recordId: string;
  targetId: string;
  connectionId: string;
  actor: Actor;
  confirmedAt: string;
  expiresAt: string;
  /** Absent (or not v 2) only on records written before the current re-confirm rule; such a record cannot publish (confirm again). */
  live?: ReviewLiveState;
}

export interface CommandRow {
  commandId: string;
  connectionId: string;
  kind: CommandKind;
  idempotencyKey: string;
  requestHash: string;
  actor: Actor;
  pages: PageRef[];
  /** publish-reviewed: related page IDs the author selected explicitly (§10). */
  relatedPages: string[];
  state: CommandState;
  stage: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  attempt: number;
  leaseOwner: string | null;
  leaseExpiresAt: number | null;
  notBefore: number | null;
  /** The associated publisher operation (preview or publish intent), written before its CAS. */
  intentId: string | null;
  reviewRecordId: string | null;
  reviewTargetId: string | null;
  /** publish-reviewed: the confirm-review command whose review record it publishes (instead of `reviewRecordId`). */
  confirmCommandId: string | null;
  result: Record<string, unknown> | null;
  createdAt: string;
  updatedAt: string;
}

export interface CommandEvent {
  at: string;
  state: string;
  stage: string | null;
  message: string | null;
}

export { IdempotencyConflict, newId } from './store-schema.js';

export interface NewCommand {
  connectionId: string;
  kind: CommandKind;
  idempotencyKey: string;
  requestHash: string;
  actor: Actor;
  pages: PageRef[];
  relatedPages?: string[];
  reviewRecordId?: string | null;
  reviewTargetId?: string | null;
  confirmCommandId?: string | null;
}

export interface CommandPatch {
  state?: CommandState;
  stage?: string | null;
  errorCode?: string | null;
  errorMessage?: string | null;
  result?: Record<string, unknown> | null;
  reviewTargetId?: string | null;
  reviewRecordId?: string | null;
  intentId?: string | null;
  notBefore?: number | null;
}

export interface IntegrationStore {
  readonly path: string;
  /** Inserts durably, or returns the command of the same key + hash; a different hash throws IdempotencyConflict. A record already reserved returns its command. */
  insertCommand(command: NewCommand, now: Date): { command: CommandRow; created: boolean };
  getCommand(commandId: string): CommandRow | null;
  /** The oldest runnable command of the connection, leased to `owner`; null when one is leased already (one at a time) or none is runnable. */
  claim(connectionId: string, owner: string, leaseMs: number, now: number): CommandRow | null;
  renew(commandId: string, owner: string, leaseMs: number, now: number): boolean;
  /** Whether claim() would find a command now (ignoring leases held by others). */
  hasRunnable(connectionId: string, now: number): boolean;
  release(commandId: string, owner: string): void;
  update(commandId: string, patch: CommandPatch, now: Date, message?: string | null): CommandRow;
  /** Association before any ref mutation; idempotent for the same intent, refuses another one. */
  associateIntent(commandId: string, intentId: string, now: Date): void;
  events(commandId: string): CommandEvent[];
  activeCommandFor(connectionId: string, page: PageRef): CommandRow | null;
  insertTarget(target: ReviewTarget): void;
  getTarget(targetId: string): ReviewTarget | null;
  latestTargetFor(connectionId: string, page: PageRef): ReviewTarget | null;
  /** Whether a preview media key belongs to a review target of the connection. */
  targetHasMedia(connectionId: string, mediaKey: string): boolean;
  /** Same key + hash returns the stored record; a different hash throws IdempotencyConflict. */
  insertRecord(record: ReviewRecord, idempotencyKey: string, requestHash: string): { record: ReviewRecord; created: boolean };
  findRecord(connectionId: string, idempotencyKey: string): { record: ReviewRecord; requestHash: string } | null;
  getRecord(recordId: string): ReviewRecord | null;
  close(): void;
}

export function openIntegrationStore(file: string): IntegrationStore {
  if (file !== ':memory:') mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  const db = new DatabaseSync(file);
  useWal(db);
  db.exec('PRAGMA synchronous = FULL');
  db.exec(SCHEMA);
  // Columns added after the first WIP schema (no deployed databases yet; kept cheap and idempotent).
  const columns = (db.prepare('PRAGMA table_info(commands)').all() as Row[]).map((c) => String(c.name));
  if (!columns.includes('related_pages')) db.exec("ALTER TABLE commands ADD COLUMN related_pages TEXT NOT NULL DEFAULT '[]'");
  if (!columns.includes('confirm_command_id')) db.exec('ALTER TABLE commands ADD COLUMN confirm_command_id TEXT');

  let depth = 0;
  function tx<T>(fn: () => T): T {
    if (depth > 0) return fn();
    db.exec('BEGIN IMMEDIATE');
    depth += 1;
    try {
      const out = fn();
      db.exec('COMMIT');
      return out;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    } finally {
      depth -= 1;
    }
  }

  const getCommand = (commandId: string): CommandRow | null => {
    const row = db.prepare('SELECT * FROM commands WHERE command_id = ?').get(commandId) as Row | undefined;
    return row ? toCommand(row) : null;
  };

  const event = (commandId: string, at: string, state: string, stage: string | null, message: string | null): void => {
    db.prepare('INSERT INTO command_events (command_id, at, state, stage, message) VALUES (?, ?, ?, ?, ?)').run(commandId, at, state, stage, message);
  };

  const terminalList = [...TERMINAL_STATES].map((s) => `'${s}'`).join(', ');

  const core: StoreCore = { db, tx, getCommand, event, terminalList };
  return {
    path: file,
    ...commandInserts(core),
    ...commandLeases(core),
    ...commandUpdates(core),
    ...commandReads(core),
    ...reviewTargets(core),
    ...reviewRecords(core),
    close() {
      db.close();
    },
  };
}
