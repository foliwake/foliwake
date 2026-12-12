// SourceFailure: the plugin's error with a documented SourceErrorCode and a safe message (no URL, token or
// provider body). Results turn it into a diagnostic; beginScan/listItems let it propagate to the engine.
import type { Origin } from 'foliwake/plugin-api';

import { redactTemporaryUrls } from './urls.js';

/** What a SourceFailure carries besides its code and message. */
export interface SourceFailureOptions {
  retryable?: boolean;
  retryAfterMs?: number | null;
  fix?: string | null;
  origin?: Origin | null;
}

/**
 * A failure with a documented SourceErrorCode in `code` and a safe message.
 * Operations that return results (checkConnection, readPage, readMedia) turn
 * it into a diagnostic; beginScan/listItems let it propagate, and the engine
 * recognises the documented code of a thrown error (the engine
 * documents this code). `retryable`, `retryAfterMs` and `fix` are used for the plugin's
 * own results only; the engine does not rely on them for thrown errors.
 */
export class SourceFailure extends Error {
  // Declared only: the constructor assigns them after `name`, in this order (the order of own keys is kept).
  declare code: string;
  declare retryable: boolean;
  declare retryAfterMs: number | null;
  declare fix: string | null;
  declare origin: Origin | null;

  /** @param message safe text: no URL, token or provider body */
  constructor(code: string, message: string, options: SourceFailureOptions = {}) {
    super(redactTemporaryUrls(message));
    this.name = 'SourceFailure';
    this.code = code;
    this.retryable = options.retryable ?? false;
    this.retryAfterMs = options.retryAfterMs ?? null;
    this.fix = options.fix == null ? null : redactTemporaryUrls(options.fix);
    this.origin = options.origin ?? null;
  }
}
