// Runtime secrets of a session (access tokens, signed JWT assertions) and the adapter for the engine's
// `SessionContext.registerSecret`, plus the secret strings of a credential set (`constituentSecrets`, shared
// with google-drive-markdown and git-markdown). The rules are described at createSecretRegistry.
import type { SessionContext } from 'foliwake/plugin-api';

import { secretValues } from './credentials.js';
import { SourceFailure } from './source-failure.js';

const MIN_LENGTH = 8;

const UNSUPPORTED_MESSAGE =
  'this Foliwake engine cannot register runtime secrets (SessionContext.registerSecret); ' +
  'the Google connectors need it for access tokens';
const LIMIT_MESSAGE = 'too many runtime secrets in this session (the engine registration limit was reached)';

/** What createSecretRegistry returns. */
export interface SecretRegistry {
  /** Whether runtime secrets can be used at all (fails before a token is obtained). */
  assertSupported(): void;
  /**
   * Registers a runtime secret with the engine before its first use and
   * keeps it for the plugin's own output checks. Throws SourceFailure (no
   * secret in the text).
   */
  add(value: string): void;
  /** Every runtime secret recorded so far (for the plugin's own output checks). */
  values(): string[];
}

/**
 * The runtime secret registry of a session. Always on. Per the agreed semantics:
 * - every value is registered with the engine BEFORE it is used in a request;
 * - an engine without `registerSecret` → SOURCE_UNSUPPORTED before any token is used;
 * - the engine's RangeError at the 64-value cap → SOURCE_LIMIT_EXCEEDED
 *   (the value is not used); re-registering a value is free.
 * The plugin's own redaction stays as an additional layer.
 */
export function createSecretRegistry(ctx: SessionContext): SecretRegistry {
  const values = new Set<string>();
  const register = ctx.registerSecret;
  return {
    assertSupported() {
      if (typeof register !== 'function') {
        throw new SourceFailure('SOURCE_UNSUPPORTED', UNSUPPORTED_MESSAGE, {
          fix: 'Upgrade Foliwake to a version that supports registerSecret.',
        });
      }
    },
    add(value: string) {
      // The engine refuses values under 8 characters; such a value is never a real token, so it is never used.
      if (typeof value !== 'string' || value.length < MIN_LENGTH) {
        throw new SourceFailure('SOURCE_UNAVAILABLE', 'Google returned an implausibly short credential', {
          retryable: true,
        });
      }
      this.assertSupported();
      try {
        (register as (value: string) => void).call(ctx, value);
      } catch (error) {
        if (error instanceof RangeError) {
          throw new SourceFailure('SOURCE_LIMIT_EXCEEDED', LIMIT_MESSAGE, {
            retryable: true,
            fix: 'Sync again; fewer token refreshes happen in a new session.',
          });
        }
        throw new SourceFailure('SOURCE_UNSUPPORTED', 'the engine refused to register a runtime secret', {
          retryable: false,
        });
      }
      values.add(value);
    },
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
 */
export function constituentSecrets(credentials: Readonly<Record<string, string>>): string[] {
  const out = new Set(secretValues(credentials));
  for (const value of [...out]) {
    if (!value.includes('\n')) continue;
    out.add(value.replace(/\r?\n/g, '\\n'));
    out.add(value.replace(/\r?\n/g, '\r\n'));
    if (value.includes('-----BEGIN')) out.add(value.replace(/-----[A-Z ]+-----/g, '').replace(/\s+/g, ''));
  }
  return [...out].filter((v) => v.length >= MIN_LENGTH);
}
