// Why a step of the journal cannot go on (docs/contracts/media-catalog.md §3.4): what a read found, sorted by what the
// caller does with it. Evidence, an unsupported store, an unsupported root and a changed root refuse the scope until
// the process restarts (the latch); an unknown read is answered by the enclosing operation's own policy.
import { CatalogError, type CatalogErrorCode } from '../errors.js';

export type HaltKind = 'evidence' | 'store-unsupported' | 'root-unsupported' | 'root-changed' | 'unknown';

export class Halt extends Error {
  constructor(
    readonly kind: HaltKind,
    message: string,
  ) {
    super(message);
    this.name = 'Halt';
  }
}

export const evidence = (message: string): Halt => new Halt('evidence', message);
export const unknownRead = (message: string): Halt => new Halt('unknown', message);
export const storeUnsupported = (message: string): Halt => new Halt('store-unsupported', message);

const LATCHED: Record<Exclude<HaltKind, 'unknown'>, { code: CatalogErrorCode; message: string }> = {
  evidence: {
    code: 'CATALOG_INTEGRITY',
    message: 'The store holds what this catalog journal cannot hold; the catalog is refused until a restart.',
  },
  'store-unsupported': {
    code: 'STORE_UNSUPPORTED',
    message: 'The store broke a capability the catalog journal relies on; the catalog is refused until a restart.',
  },
  'root-unsupported': {
    code: 'CATALOG_ROOT_UNSUPPORTED',
    message: 'The root of the catalog journal is of a format or state this engine does not read or write.',
  },
  'root-changed': {
    code: 'CATALOG_ROOT_CHANGED',
    message: 'The root of the catalog journal names another epoch than this process read; refused until a restart.',
  },
};

/** The error a halt that latches the scope answers with, its finding in the details. */
export function latchedError(halt: Halt): CatalogError {
  if (halt.kind === 'unknown') throw new TypeError('An unknown read does not latch the scope.');
  const { code, message } = LATCHED[halt.kind];
  return new CatalogError(code, message, { found: halt.message });
}

/** The answer of a read, a status or readiness to a read the store did not answer. */
export const unavailableError = (halt: Halt): CatalogError =>
  new CatalogError('STORE_UNAVAILABLE', 'The store did not answer a read of the catalog journal.', {
    found: halt.message,
  });
