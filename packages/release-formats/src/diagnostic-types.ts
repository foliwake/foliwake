// The shape of a diagnostic, shared by the rules in this package and the engine's diagnostics.
export const SEVERITY = Object.freeze({ error: 'error', warning: 'warning' } as const);
export type Severity = (typeof SEVERITY)[keyof typeof SEVERITY];

/** A diagnostic (§7.1): every key present, in contract key order. */
export interface Diagnostic {
  code: string;
  severity: Severity;
  file: string;
  line: number;
  column: number;
  component: string | null;
  field: string | null;
  message: string;
  fix: string | null;
}
