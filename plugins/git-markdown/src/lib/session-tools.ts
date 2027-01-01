// What every operation of a git-markdown session shares: the source's names (target, binding, repository
// paths), redaction of the plugin's own texts, diagnostics and origins, the engine's repository access of an
// operation, the cancellation and deadline check, and the scans of the session.
import type { OperationContext, Origin, RepositoryAccess, SessionContext, SourceDiagnostic } from 'foliwake/plugin-api';

import { codedError } from './failures.js';
import { MAX_PATH } from './paths.js';
import type { Scan } from './scan-types.js';
import { bindingOf, canonicalRepository, type GitSettings } from './settings.js';

/** A diagnostic's required parts; the rest defaults to an error of this source without origin or fix. */
export type DiagnosticParts = Pick<SourceDiagnostic, 'code' | 'operation' | 'message'> & Partial<SourceDiagnostic>;

/** A failure found before an operation starts (cancelled, or past its deadline). */
export type Precheck = { code: string; message: string; retryable: boolean };

/** The shared parts of one session (createSessionTools). */
export type SessionTools = ReturnType<typeof createSessionTools>;

export const UNSUPPORTED_FIX =
  'Run this plugin on a Foliwake engine with the Git acquisition (requestRepository / op.repository).';
const NO_ACQUISITION =
  'this engine does not provide the Git acquisition (SessionContext.requestRepository); ' +
  'the plugin never connects to a repository itself';
const NO_ACCESS =
  'the operation has no engine repository access (op.repository); the plugin never connects to a repository itself';

/** The source as the plugin names it in texts: the repository, branch and folder. */
function targetOf(settings: GitSettings): string {
  const folder = settings.subfolder === '' ? '' : `, folder ${settings.subfolder}`;
  return `${canonicalRepository(settings.repository)} (branch ${settings.branch}${folder})`;
}

/**
 * The shared parts of a session.
 * @param requested requestRepository was available and accepted the request in create()
 */
export function createSessionTools(settings: GitSettings, ctx: SessionContext, requested: boolean) {
  const sourceId = ctx.sourceId;
  const prefix = settings.subfolder === '' ? '' : `${settings.subfolder}/`;
  // The plugin never uses the token; its value only serves as a defensive
  // redaction of the plugin's own texts (the engine redacts again).
  const credential = ctx.credentials.token;
  const token = typeof credential === 'string' && credential.length >= 3 ? credential : null;
  const redact = (text: string): string => (token === null ? text : text.split(token).join('[redacted]'));
  const scans = new Map<string, Scan>();

  function diagnostic(partial: DiagnosticParts): SourceDiagnostic {
    const defaults = { severity: 'error' as const, nativeId: null, origin: null, fix: null, retryable: false };
    const d = { ...defaults, source: sourceId, ...partial };
    return { ...d, message: redact(d.message), fix: d.fix === null ? null : redact(d.fix) };
  }

  return {
    sourceId,
    target: targetOf(settings),
    binding: bindingOf(settings),
    scans,
    collectionDocumentRoot: ctx.collectionDocumentRoot ?? (() => null),
    redact,
    diagnostic,

    /** The repository-relative path of a folder-relative one. */
    repoPath: (relative: string): string => `${prefix}${relative}`,

    fileOrigin: (file: string, line = 1): Origin | null =>
      file.length <= MAX_PATH ? { kind: 'file', file, line, column: 1 } : null,

    /** The engine's repository access of this operation, or the SOURCE_UNSUPPORTED reason there is none. */
    accessOf(op: OperationContext): RepositoryAccess | string {
      if (!requested) return NO_ACQUISITION;
      if (!op.repository) return NO_ACCESS;
      return op.repository;
    },

    /** Cancellation and deadline before work starts. */
    precheck(op: OperationContext): Precheck | null {
      // Aligned with the engine acquisition: a cancellation is never retryable (never retried automatically).
      if (op.signal.aborted)
        return { code: 'SOURCE_CANCELLED', message: 'the operation was cancelled', retryable: false };
      if (Date.now() >= op.deadline) {
        return { code: 'SOURCE_LIMIT_EXCEEDED', message: 'the operation deadline has passed', retryable: true };
      }
      return null;
    },

    scanOf(scanId: string): Scan {
      const scan = scans.get(scanId);
      if (!scan) throw codedError('SOURCE_INVALID_OUTPUT', 'git-markdown: unknown scan');
      return scan;
    },
  };
}
