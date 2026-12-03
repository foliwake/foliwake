// The integration database's schema and command row mapping, moved from store.ts: the tables of commands and
// their events, review targets (with their pages and media) and review records.
import { randomBytes } from 'node:crypto';

import type { Actor, CommandKind, CommandRow, CommandState, PageRef } from './store.js';

export class IdempotencyConflict extends Error {
  constructor(readonly existingId: string) {
    super('This idempotency key was already used with a different request.');
    this.name = 'IdempotencyConflict';
  }
}

export const newId = (prefix: 'cmd' | 'rt' | 'rr'): string => `${prefix}_${randomBytes(16).toString('hex')}`;

export const SCHEMA = `
CREATE TABLE IF NOT EXISTS commands (
  command_id TEXT PRIMARY KEY,
  connection TEXT NOT NULL,
  kind TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  actor TEXT NOT NULL,
  pages TEXT NOT NULL,
  related_pages TEXT NOT NULL DEFAULT '[]',
  state TEXT NOT NULL,
  stage TEXT,
  error_code TEXT,
  error_message TEXT,
  attempt INTEGER NOT NULL DEFAULT 0,
  lease_owner TEXT,
  lease_expires_at INTEGER,
  not_before INTEGER,
  intent_id TEXT,
  review_record_id TEXT,
  review_target_id TEXT,
  confirm_command_id TEXT,
  result TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (connection, idempotency_key)
);
CREATE INDEX IF NOT EXISTS commands_record ON commands (review_record_id);
CREATE INDEX IF NOT EXISTS commands_queue ON commands (connection, state, created_at);
CREATE TABLE IF NOT EXISTS command_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  command_id TEXT NOT NULL,
  at TEXT NOT NULL,
  state TEXT NOT NULL,
  stage TEXT,
  message TEXT
);
CREATE TABLE IF NOT EXISTS review_targets (
  target_id TEXT PRIMARY KEY,
  connection TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS review_target_pages (
  target_id TEXT NOT NULL,
  connection TEXT NOT NULL,
  uuid TEXT NOT NULL,
  lang TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (target_id, uuid, lang)
);
CREATE TABLE IF NOT EXISTS review_target_media (
  connection TEXT NOT NULL,
  media_key TEXT NOT NULL,
  target_id TEXT NOT NULL,
  PRIMARY KEY (connection, media_key, target_id)
);
CREATE TABLE IF NOT EXISTS review_records (
  record_id TEXT PRIMARY KEY,
  connection TEXT NOT NULL,
  target_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (connection, idempotency_key)
);
`;

export type Row = Record<string, unknown>;
export const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const num = (v: unknown): number | null => (typeof v === 'number' ? v : typeof v === 'bigint' ? Number(v) : null);

export function toCommand(row: Row): CommandRow {
  return {
    commandId: String(row.command_id),
    connectionId: String(row.connection),
    kind: String(row.kind) as CommandKind,
    idempotencyKey: String(row.idempotency_key),
    requestHash: String(row.request_hash),
    actor: JSON.parse(String(row.actor)) as Actor,
    pages: JSON.parse(String(row.pages)) as PageRef[],
    relatedPages: JSON.parse(String(row.related_pages ?? '[]')) as string[],
    state: String(row.state) as CommandState,
    stage: str(row.stage),
    errorCode: str(row.error_code),
    errorMessage: str(row.error_message),
    attempt: num(row.attempt) ?? 0,
    leaseOwner: str(row.lease_owner),
    leaseExpiresAt: num(row.lease_expires_at),
    notBefore: num(row.not_before),
    intentId: str(row.intent_id),
    reviewRecordId: str(row.review_record_id),
    reviewTargetId: str(row.review_target_id),
    confirmCommandId: str(row.confirm_command_id),
    result:
      row.result === null || row.result === undefined
        ? null
        : (JSON.parse(String(row.result)) as Record<string, unknown>),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}
