// Engine errors for an error tracker. PR 1 of the observability plan
// (docs/operations/observability.md) fixes the call shape only: no tracker is
// configured, so a call does nothing. A later PR sends the error, scrubbed
// like a log record and with the current context's identifiers, to a
// Sentry-compatible address when one is configured.

/** Reports an unexpected error. No tracker yet: does nothing. */
export function reportError(_error: unknown): void {}
