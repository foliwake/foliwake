// The command methods of the integration store, moved from store.ts: insert with idempotency keys, leases (one
// command at a time per connection), updates with their events, and the command → publisher intent association
// (written before any ref mutation of that intent, plan §8).
import type { DatabaseSync } from 'node:sqlite';

import type { CommandRow, IntegrationStore } from './store.js';
import { type Row, IdempotencyConflict, newId, str, toCommand } from './store-schema.js';

/** What the store's methods read from openIntegrationStore. */
export interface StoreCore {
  db: DatabaseSync;
  tx<T>(fn: () => T): T;
  getCommand(commandId: string): CommandRow | null;
  event(commandId: string, at: string, state: string, stage: string | null, message: string | null): void;
  terminalList: string;
}

export function commandInserts(core: StoreCore): Pick<IntegrationStore, 'insertCommand' | 'getCommand'> {
  const { db, tx, getCommand, event } = core;
  return {
    insertCommand(command, now) {
      return tx(() => {
        const existing = db
          .prepare('SELECT * FROM commands WHERE connection = ? AND idempotency_key = ?')
          .get(command.connectionId, command.idempotencyKey) as Row | undefined;
        if (existing) {
          const found = toCommand(existing);
          if (found.requestHash !== command.requestHash) throw new IdempotencyConflict(found.commandId);
          return { command: found, created: false };
        }
        if (command.kind === 'publish-reviewed' && command.confirmCommandId) {
          const reserved = db
            .prepare(
              "SELECT * FROM commands WHERE kind = 'publish-reviewed' AND confirm_command_id = ? AND state NOT IN ('failed', 'precommit-rejected') ORDER BY created_at DESC LIMIT 1",
            )
            .get(command.confirmCommandId) as Row | undefined;
          if (reserved) return { command: toCommand(reserved), created: false };
        }
        if (command.kind === 'publish-reviewed' && command.reviewRecordId) {
          // A record is reserved to one logical publish: a command that may still commit (or did)
          // keeps it; one that ended in a proven non-commit (failed, precommit-rejected) frees it
          // for a retry against the same pins.
          const reserved = db
            .prepare(
              "SELECT * FROM commands WHERE kind = 'publish-reviewed' AND review_record_id = ? AND state NOT IN ('failed', 'precommit-rejected') ORDER BY created_at DESC, rowid DESC LIMIT 1",
            )
            .get(command.reviewRecordId) as Row | undefined;
          if (reserved) return { command: toCommand(reserved), created: false };
        }
        const id = newId('cmd');
        const at = now.toISOString();
        db.prepare(
          `INSERT INTO commands (command_id, connection, kind, idempotency_key, request_hash, actor, pages, related_pages, state, stage, review_record_id, review_target_id, confirm_command_id, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'accepted', 'accepted', ?, ?, ?, ?, ?)`,
        ).run(
          id,
          command.connectionId,
          command.kind,
          command.idempotencyKey,
          command.requestHash,
          JSON.stringify(command.actor),
          JSON.stringify(command.pages),
          JSON.stringify(command.relatedPages ?? []),
          command.reviewRecordId ?? null,
          command.reviewTargetId ?? null,
          command.confirmCommandId ?? null,
          at,
          at,
        );
        event(id, at, 'accepted', 'accepted', null);
        return { command: getCommand(id) as CommandRow, created: true };
      });
    },
    getCommand,
  };
}

export function commandLeases(core: StoreCore): Pick<IntegrationStore, 'claim' | 'hasRunnable' | 'renew' | 'release'> {
  const { db, tx, getCommand, terminalList } = core;
  return {
    claim(connectionId, owner, leaseMs, now) {
      return tx(() => {
        const busy = db
          .prepare(
            `SELECT command_id FROM commands WHERE connection = ? AND state NOT IN (${terminalList}) AND lease_owner IS NOT NULL AND lease_expires_at > ?`,
          )
          .get(connectionId, now) as Row | undefined;
        if (busy) return null;
        const row = db
          .prepare(
            `SELECT * FROM commands WHERE connection = ? AND state NOT IN (${terminalList}) AND (lease_expires_at IS NULL OR lease_expires_at <= ?) AND (not_before IS NULL OR not_before <= ?) ORDER BY created_at, rowid LIMIT 1`,
          )
          .get(connectionId, now, now) as Row | undefined;
        if (!row) return null;
        const id = String(row.command_id);
        db.prepare(
          'UPDATE commands SET lease_owner = ?, lease_expires_at = ?, attempt = attempt + 1 WHERE command_id = ?',
        ).run(owner, now + leaseMs, id);
        return getCommand(id);
      });
    },
    hasRunnable(connectionId, now) {
      const row = db
        .prepare(
          `SELECT command_id FROM commands WHERE connection = ? AND state NOT IN (${terminalList}) AND (lease_expires_at IS NULL OR lease_expires_at <= ?) AND (not_before IS NULL OR not_before <= ?) LIMIT 1`,
        )
        .get(connectionId, now, now);
      return row !== undefined;
    },
    renew(commandId, owner, leaseMs, now) {
      const changed = db
        .prepare('UPDATE commands SET lease_expires_at = ? WHERE command_id = ? AND lease_owner = ?')
        .run(now + leaseMs, commandId, owner);
      return Number(changed.changes) === 1;
    },
    release(commandId, owner) {
      db.prepare(
        'UPDATE commands SET lease_owner = NULL, lease_expires_at = NULL WHERE command_id = ? AND lease_owner = ?',
      ).run(commandId, owner);
    },
  };
}

export function commandUpdates(core: StoreCore): Pick<IntegrationStore, 'update' | 'associateIntent'> {
  const { tx, db, getCommand, event } = core;
  return {
    update(commandId, patch, now, message = null) {
      return tx(() => {
        const current = getCommand(commandId);
        if (!current) throw new Error(`integration command ${commandId} does not exist`);
        const next = { ...current };
        if (patch.state !== undefined) next.state = patch.state;
        if (patch.stage !== undefined) next.stage = patch.stage;
        if (patch.errorCode !== undefined) next.errorCode = patch.errorCode;
        if (patch.errorMessage !== undefined) next.errorMessage = patch.errorMessage;
        if (patch.result !== undefined) next.result = patch.result;
        if (patch.reviewTargetId !== undefined) next.reviewTargetId = patch.reviewTargetId;
        if (patch.reviewRecordId !== undefined) next.reviewRecordId = patch.reviewRecordId;
        if (patch.intentId !== undefined) next.intentId = patch.intentId;
        if (patch.notBefore !== undefined) next.notBefore = patch.notBefore;
        const at = now.toISOString();
        db.prepare(
          'UPDATE commands SET state = ?, stage = ?, error_code = ?, error_message = ?, result = ?, review_target_id = ?, review_record_id = ?, intent_id = ?, not_before = ?, updated_at = ? WHERE command_id = ?',
        ).run(
          next.state,
          next.stage,
          next.errorCode,
          next.errorMessage,
          next.result === null ? null : JSON.stringify(next.result),
          next.reviewTargetId,
          next.reviewRecordId,
          next.intentId,
          next.notBefore,
          at,
          commandId,
        );
        if (patch.state !== undefined || patch.stage !== undefined || message)
          event(commandId, at, next.state, next.stage, message);
        return getCommand(commandId) as CommandRow;
      });
    },
    associateIntent(commandId, intentId, now) {
      tx(() => {
        const current = getCommand(commandId);
        if (!current) throw new Error(`integration command ${commandId} does not exist`);
        if (current.intentId === intentId) return;
        if (current.intentId !== null)
          throw new Error(
            `integration command ${commandId} is already associated with publisher operation ${current.intentId}`,
          );
        const at = now.toISOString();
        db.prepare('UPDATE commands SET intent_id = ?, updated_at = ? WHERE command_id = ?').run(
          intentId,
          at,
          commandId,
        );
        event(commandId, at, current.state, current.stage, `associated with publisher operation ${intentId}`);
      });
    },
  };
}

export function commandReads(core: StoreCore): Pick<IntegrationStore, 'events' | 'activeCommandFor'> {
  const { db, terminalList } = core;
  return {
    events(commandId) {
      return (
        db
          .prepare('SELECT at, state, stage, message FROM command_events WHERE command_id = ? ORDER BY id')
          .all(commandId) as Row[]
      ).map((r) => ({
        at: String(r.at),
        state: String(r.state),
        stage: str(r.stage),
        message: str(r.message),
      }));
    },
    activeCommandFor(connectionId, page) {
      const rows = db
        .prepare(
          `SELECT * FROM commands WHERE connection = ? AND state NOT IN (${terminalList}) ORDER BY created_at DESC, rowid DESC`,
        )
        .all(connectionId) as Row[];
      for (const row of rows) {
        const command = toCommand(row);
        if (command.pages.some((p) => p.uuid === page.uuid && p.lang === page.lang)) return command;
      }
      return null;
    },
  };
}
