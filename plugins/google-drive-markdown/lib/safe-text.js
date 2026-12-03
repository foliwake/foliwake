// Hiding the secrets of a google-drive-markdown session in everything it shows:
// names and paths in messages and origins (shownPath, shownText, shownMeta),
// Markdown content (markdownLeaks), log lines and diagnostics (redact).
//
// A Drive name or path is chosen by whoever can write to the folder, so it may
// carry credential material of this source; every name, path or Drive value
// that goes into a warning, an error message, a fix or an origin passes
// through one of the formatters here. Texts the engine receives are redacted
// once more (diagnostic, redactedFailure, logTo).
import { SourceFailure } from '@foliwake/google-docs/http';

import { markdownLeaks as markdownLeaksAmong, textLeaks } from './leaks.js';
import { MAX_PATH } from './policy.js';

/**
 * @typedef {import('foliwake/plugin-api').SourceDiagnostic} SourceDiagnostic
 * @typedef {import('foliwake/plugin-api').Origin} Origin
 * @typedef {ReturnType<typeof createSafeText>} SafeText
 */

/**
 * The formatters of one session. `runtimeSecrets` grows while the session runs (access tokens,
 * assertions), so every check uses the secrets known at that moment.
 * @param {object} options
 * @param {string} options.sourceId  names the source in diagnostics
 * @param {string} options.prefix  the subfolder with a trailing '/', or ''
 * @param {readonly string[]} options.credentialSecrets  the parts of the credentials (leaks.js constituentSecrets)
 * @param {{ values(): Iterable<string> }} options.runtimeSecrets  the session's registered runtime secrets
 */
export function createSafeText({ sourceId, prefix, credentialSecrets, runtimeSecrets }) {
  /** Every secret of the session, longest first (so a longer value is redacted before its parts). */
  const allSecrets = () =>
    [...new Set([...credentialSecrets, ...runtimeSecrets.values()])].sort((a, b) => b.length - a.length);
  /** Whether `text` contains a secret of this source (leaks.js textLeaks). @param {string} text */
  const leaks = (text) => textLeaks(text, allSecrets());
  /** Whether a Markdown page carries a secret of this source in any form a reader gets back (leaks.js). @param {string} markdown */
  const markdownLeaks = (markdown) => markdownLeaksAmong(markdown, allSecrets());
  /** The neutral text for a name or path that carries credential material (never the name itself). @param {string | null} id */
  const placeholder = (id) =>
    id && /^[A-Za-z0-9_-]{1,200}$/.test(id) && !leaks(id)
      ? `a file whose name contains credential material (Drive file ${id})`
      : id
        ? 'a file whose name contains credential material'
        : 'a name that contains credential material';
  /**
   * THE formatter for Drive metadata values other than names (a MIME type, an ID) that go into a
   * message: the value when it is plausible (`[A-Za-z0-9.+/-]`, at most 255 characters) and carries
   * no secret by the leaks() check, else a neutral placeholder.
   * @param {unknown} value
   */
  const shownMeta = (value) =>
    typeof value === 'string' && /^[A-Za-z0-9.+/-]{1,255}$/.test(value) && !leaks(value)
      ? value
      : 'an unrecognised value';
  /** The Drive-folder-relative path of a path relative to the root folder. @param {string} relative */
  const drivePath = (relative) => `${prefix}${relative}`;
  /**
   * THE function for every name or path that goes into a warning, an error message, a fix or an
   * origin: the Drive-folder-relative path, or the neutral placeholder when the path matches a
   * secret by the same normalized check as content (leaks: raw, escape- and reference-decoded,
   * percent-decoded, whitespace-stripped, key skeleton).
   * @param {string} relative a path relative to the configured folder ('' for the folder itself)
   * @param {string | null} [id] the Drive file ID (not a secret), named in the placeholder
   */
  const shownPath = (relative, id = null) => {
    const full = drivePath(relative);
    return leaks(full) ? placeholder(id) : full;
  };
  /** Like shownPath() for a text that is not a folder-relative path (the subfolder setting). @param {string} text */
  const shownText = (text) => (leaks(text) ? placeholder(null) : text);
  /** `text` with every secret of this source replaced. @param {string} text */
  const redact = (text) => allSecrets().reduce((out, secret) => out.split(secret).join('[redacted]'), text);
  /** A redacting view of an operation's logger. @param {{ info(m: string): void, warn(m: string): void }} logger */
  const logTo = (logger) => ({
    info: (/** @type {string} */ m) => logger.info(redact(m)),
    warn: (/** @type {string} */ m) => logger.warn(redact(m)),
  });
  /**
   * @param {Pick<SourceDiagnostic, 'code' | 'operation' | 'message'> & Partial<SourceDiagnostic>} partial
   * @returns {SourceDiagnostic}
   */
  const diagnostic = (partial) => {
    const d = {
      severity: /** @type {'error'} */ ('error'),
      nativeId: null,
      origin: null,
      fix: null,
      retryable: false,
      source: sourceId,
      ...partial,
    };
    return { ...d, message: redact(d.message), fix: d.fix === null ? null : redact(d.fix) };
  };
  /** A SourceFailure with its texts redacted (thrown from beginScan, read by the engine). @param {unknown} error */
  const redactedFailure = (error) => {
    if (error instanceof SourceFailure) {
      error.message = redact(error.message);
      if (error.fix !== null) error.fix = redact(error.fix);
    }
    return error;
  };
  /** @param {string} file @returns {Origin | null} */
  const fileOrigin = (file, line = 1) =>
    file !== '' && file.length <= MAX_PATH && !leaks(file) ? { kind: 'file', file, line, column: 1 } : null;

  return {
    allSecrets,
    leaks,
    markdownLeaks,
    shownMeta,
    drivePath,
    shownPath,
    shownText,
    redact,
    logTo,
    diagnostic,
    redactedFailure,
    fileOrigin,
  };
}
