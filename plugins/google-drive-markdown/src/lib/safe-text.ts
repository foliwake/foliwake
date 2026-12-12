// Hiding the secrets of a google-drive-markdown session in everything it shows:
// names and paths in messages and origins (shownPath, shownText, shownMeta),
// Markdown content (markdownLeaks), log lines and diagnostics (redact).

/*
 * A Drive name or path is chosen by whoever can write to the folder, so it may
 * carry credential material of this source; every name, path or Drive value
 * that goes into a warning, an error message, a fix or an origin passes
 * through one of the formatters here. Texts the engine receives are redacted
 * once more (diagnostic, redactedFailure, logTo).
 */
import { SourceFailure } from '@foliwake/google-docs/http';
import type { Origin, SourceDiagnostic } from 'foliwake/plugin-api';

import { markdownLeaks as markdownLeaksAmong, textLeaks } from './leaks.js';
import { MAX_PATH } from './policy.js';

export type SafeText = ReturnType<typeof createSafeText>;

type SafeTextOptions = {
  /** names the source in diagnostics */
  sourceId: string;
  /** the subfolder with a trailing '/', or '' */
  prefix: string;
  /** the parts of the credentials (leaks.ts constituentSecrets) */
  credentialSecrets: readonly string[];
  /** the session's registered runtime secrets */
  runtimeSecrets: { values(): Iterable<string> };
};

type DiagnosticPart = Pick<SourceDiagnostic, 'code' | 'operation' | 'message'> & Partial<SourceDiagnostic>;

/** The secret checks of a session: every secret known now, the leak checks and redaction. */
function secretChecks(
  credentialSecrets: SafeTextOptions['credentialSecrets'],
  runtimeSecrets: SafeTextOptions['runtimeSecrets'],
) {
  /** Every secret of the session, longest first (so a longer value is redacted before its parts). */
  const allSecrets = () =>
    [...new Set([...credentialSecrets, ...runtimeSecrets.values()])].sort((a, b) => b.length - a.length);
  /** Whether `text` contains a secret of this source (leaks.ts textLeaks). */
  const leaks = (text: string) => textLeaks(text, allSecrets());
  /** Whether a Markdown page carries a secret of this source in any form a reader gets back (leaks.ts). */
  const markdownLeaks = (markdown: string) => markdownLeaksAmong(markdown, allSecrets());
  /** `text` with every secret of this source replaced. */
  const redact = (text: string) => allSecrets().reduce((out, secret) => out.split(secret).join('[redacted]'), text);
  return { allSecrets, leaks, markdownLeaks, redact };
}

/** The neutral text for a name or path that carries credential material (never the name itself). */
function placeholderFor(id: string | null, leaks: (text: string) => boolean): string {
  if (id && /^[A-Za-z0-9_-]{1,200}$/.test(id) && !leaks(id)) {
    return `a file whose name contains credential material (Drive file ${id})`;
  }
  return id ? 'a file whose name contains credential material' : 'a name that contains credential material';
}

/**
 * The formatters of one session. `runtimeSecrets` grows while the session runs (access tokens,
 * assertions), so every check uses the secrets known at that moment.
 */
export function createSafeText({ sourceId, prefix, credentialSecrets, runtimeSecrets }: SafeTextOptions) {
  const { allSecrets, leaks, markdownLeaks, redact } = secretChecks(credentialSecrets, runtimeSecrets);
  const placeholder = (id: string | null) => placeholderFor(id, leaks);
  /**
   * THE formatter for Drive metadata values other than names (a MIME type, an ID) that go into a
   * message: the value when it is plausible (`[A-Za-z0-9.+/-]`, at most 255 characters) and carries
   * no secret by the leaks() check, else a neutral placeholder.
   */
  const shownMeta = (value: unknown) =>
    typeof value === 'string' && /^[A-Za-z0-9.+/-]{1,255}$/.test(value) && !leaks(value)
      ? value
      : 'an unrecognised value';
  /** The Drive-folder-relative path of a path relative to the root folder. */
  const drivePath = (relative: string) => `${prefix}${relative}`;
  /**
   * THE function for every name or path that goes into a warning, an error message, a fix or an
   * origin: the Drive-folder-relative path, or the neutral placeholder when the path matches a
   * secret by the same normalized check as content (leaks: raw, escape- and reference-decoded,
   * percent-decoded, whitespace-stripped, key skeleton).
   * `relative`: a path relative to the configured folder ('' for the folder itself);
   * `id`: the Drive file ID (not a secret), named in the placeholder.
   */
  const shownPath = (relative: string, id: string | null = null) => {
    const full = drivePath(relative);
    return leaks(full) ? placeholder(id) : full;
  };
  /** Like shownPath() for a text that is not a folder-relative path (the subfolder setting). */
  const shownText = (text: string) => (leaks(text) ? placeholder(null) : text);
  /** A redacting view of an operation's logger. */
  const logTo = (logger: { info(m: string): void; warn(m: string): void }) => ({
    info: (m: string) => logger.info(redact(m)),
    warn: (m: string) => logger.warn(redact(m)),
  });
  const diagnostic = (partial: DiagnosticPart): SourceDiagnostic => {
    const d = {
      severity: 'error' as const,
      nativeId: null,
      origin: null,
      fix: null,
      retryable: false,
      source: sourceId,
      ...partial,
    };
    return { ...d, message: redact(d.message), fix: d.fix === null ? null : redact(d.fix) };
  };
  /** A SourceFailure with its texts redacted (thrown from beginScan, read by the engine). */
  const redactedFailure = (error: unknown) => {
    if (error instanceof SourceFailure) {
      error.message = redact(error.message);
      if (error.fix !== null) error.fix = redact(error.fix);
    }
    return error;
  };
  const fileOrigin = (file: string, line = 1): Origin | null =>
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
