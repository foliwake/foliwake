// The failure the drupal plugin throws inside a session: a documented code with a safe message,
// whether a retry can help, the wait before it and a fix for the operator. Sessions turn it into a
// SourceDiagnostic (diagnostics.ts).

export type FailureOptions = { retryable?: boolean; retryAfterMs?: number | null; fix?: string | null };

/** A failure with a documented code and a safe message. */
export class SourceFailure extends Error {
  // `declare`: no class fields are emitted, so the properties are created in the constructor's order.
  declare code: string;
  declare retryable: boolean;
  declare retryAfterMs: number | null;
  declare fix: string | null;

  constructor(code: string, message: string, options: FailureOptions = {}) {
    super(message);
    this.name = 'SourceFailure';
    this.code = code;
    this.retryable = options.retryable ?? false;
    this.retryAfterMs = options.retryAfterMs ?? null;
    this.fix = options.fix ?? null;
  }
}

export const isRecord = (value: unknown): value is Record<string, any> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
