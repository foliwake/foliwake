// Runtime secrets of a session (access tokens, signed JWT assertions) and the
// adapter for the engine's `SessionContext.registerSecret`. Always on. Per the agreed semantics:
// - every value is registered with the engine BEFORE it is used in a request;
// - an engine without `registerSecret` → SOURCE_UNSUPPORTED before any token is used;
// - the engine's RangeError at the 64-value cap → SOURCE_LIMIT_EXCEEDED
//   (the value is not used); re-registering a value is free.
// The plugin's own redaction stays as an additional layer.
import { secretValues } from './auth.js';
import { SourceFailure } from './http.js';

/** @typedef {import('foliwake/plugin-api').SessionContext} SessionContext */

const MIN_LENGTH = 8;

/** @param {SessionContext} ctx */
export function createSecretRegistry(ctx) {
  /** @type {Set<string>} */
  const values = new Set();
  const register = ctx.registerSecret;
  return {
    /** Whether runtime secrets can be used at all (fails before a token is obtained). */
    assertSupported() {
      if (typeof register !== 'function') {
        throw new SourceFailure('SOURCE_UNSUPPORTED', 'this Foliwake engine cannot register runtime secrets (SessionContext.registerSecret); the Google connectors need it for access tokens', { fix: 'Upgrade Foliwake to a version that supports registerSecret.' });
      }
    },
    /**
     * Registers a runtime secret with the engine before its first use and
     * keeps it for the plugin's own output checks. Throws SourceFailure (no
     * secret in the text).
     * @param {string} value
     */
    add(value) {
      // The engine refuses values under 8 characters; such a value is never a real token, so it is never used.
      if (typeof value !== 'string' || value.length < MIN_LENGTH) throw new SourceFailure('SOURCE_UNAVAILABLE', 'Google returned an implausibly short credential', { retryable: true });
      this.assertSupported();
      try {
        /** @type {(value: string) => void} */ (register).call(ctx, value);
      } catch (error) {
        if (error instanceof RangeError) {
          throw new SourceFailure('SOURCE_LIMIT_EXCEEDED', 'too many runtime secrets in this session (the engine registration limit was reached)', { retryable: true, fix: 'Sync again; fewer token refreshes happen in a new session.' });
        }
        throw new SourceFailure('SOURCE_UNSUPPORTED', 'the engine refused to register a runtime secret', { retryable: false });
      }
      values.add(value);
    },
    /** Every runtime secret recorded so far (for the plugin's own output checks). */
    values() {
      return [...values];
    },
  };
}

/**
 * The secret strings of a credential set, for registerSecret: secretValues (every value, the
 * private key of a service-account JSON key, its key ID and PEM body lines) plus the escaped forms a
 * file could carry (JSON `\n`, CRLF) and the PEM body without header, footer or line breaks.
 * Values under 8 characters are left out (the engine refuses them; never a real key part).
 * Shared by google-drive-markdown (leaks.js) and git-markdown (Drive art folder).
 * @param {Readonly<Record<string, string>>} credentials
 * @returns {string[]}
 */
export function constituentSecrets(credentials) {
  const out = new Set(secretValues(credentials));
  for (const value of [...out]) {
    if (!value.includes('\n')) continue;
    out.add(value.replace(/\r?\n/g, '\\n'));
    out.add(value.replace(/\r?\n/g, '\r\n'));
    if (value.includes('-----BEGIN')) out.add(value.replace(/-----[A-Z ]+-----/g, '').replace(/\s+/g, ''));
  }
  return [...out].filter((v) => v.length >= MIN_LENGTH);
}
