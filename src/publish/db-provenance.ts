// Code provenance in the state database, moved from db.ts wrap: which pinned
// revisions produced a prepared code release, and the repository each one was captured from.
import type { PublisherDatabase } from './db.js';
import type { Statements, Transaction } from './db-intents.js';
import { isText } from './db-rows.js';
import type { SourceRepository } from './records.js';

type ProvenanceQueries = Pick<PublisherDatabase, 'recordProvenance' | 'provenanceRepository' | 'provenanceOf'>;

export function provenanceQueries({ q }: Statements, transaction: Transaction): ProvenanceQueries {
  return {
    // Which pinned revisions produced a prepared code release
    // (identical artifacts from two commits share one code ID).
    recordProvenance({ codeRelease, sourceRevision, operationId, at, sourceRepository = null }) {
      const repo = sourceRepository ? JSON.stringify(sourceRepository) : null;
      transaction(() => {
        q(
          'INSERT OR IGNORE INTO code_provenance (code_release, source_revision, operation_id, recorded_at, source_repository) VALUES (?, ?, ?, ?, ?)',
        ).run(codeRelease, sourceRevision, operationId, at, repo);
        // An older row without a repository learns it; a known one is never replaced.
        if (repo) {
          q(
            'UPDATE code_provenance SET source_repository = ? WHERE code_release = ? AND source_revision = ? AND source_repository IS NULL',
          ).run(repo, codeRelease, sourceRevision);
        }
      });
    },
    // Repository identity recorded for (code release, revision), or null.
    provenanceRepository(codeRelease, sourceRevision) {
      const row = q('SELECT source_repository FROM code_provenance WHERE code_release = ? AND source_revision = ?').get(
        codeRelease,
        sourceRevision,
      );
      const stored = row?.source_repository;
      // Written by recordProvenance as JSON of a normalized SourceRepository; trusted as such.
      return stored ? (JSON.parse(String(stored)) as SourceRepository) : null;
    },
    provenanceOf(codeRelease) {
      return q('SELECT source_revision FROM code_provenance WHERE code_release = ? ORDER BY recorded_at, rowid')
        .all(codeRelease)
        .map((row) => {
          if (!isText(row.source_revision)) throw new Error('code_provenance row is malformed');
          return row.source_revision;
        });
    },
  };
}
