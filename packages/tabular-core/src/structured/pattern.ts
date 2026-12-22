// A model field's `pattern` (docs/contracts/structured-content.md §2.4): RE2 syntax, matched in time linear in the
// value by re2js, a pure JavaScript port of RE2. JavaScript's own RegExp backtracks, so one hostile pattern could
// stall a sync for hours; RE2 has no back-references and no look-around, and its matcher never backtracks.
import { RE2JS } from 're2js';

/** Code points of a pattern's source. */
export const PATTERN_LENGTH = 256;

/**
 * Instructions of the compiled program. The matcher's work is at most the value's length times this number, so the
 * cap bounds the constant of the linear time. Every realistic pattern stays far below it (a sign number: 10).
 */
export const PATTERN_PROGRAM = 1_000;

/** A pattern compiled once and matched against the whole value. */
export interface Pattern {
  readonly source: string;
  /** True when the whole value matches (RE2's full match); `^` and `$` are allowed and change nothing. */
  matches(value: string): boolean;
}

/** Why a pattern source is refused. */
export class PatternProblem extends Error {}

function compiled(source: string): RE2JS {
  try {
    return RE2JS.compile(source);
  } catch (error) {
    throw new PatternProblem(`is not an RE2 pattern (${(error as Error).message})`);
  }
}

/** Compiles a pattern source, or throws a PatternProblem that says why. */
export function compilePattern(source: string): Pattern {
  const length = [...source].length;
  if (length === 0 || length > PATTERN_LENGTH) {
    throw new PatternProblem(`must be 1 to ${PATTERN_LENGTH} characters`);
  }
  const program = compiled(source);
  if (program.programSize() > PATTERN_PROGRAM) {
    throw new PatternProblem(`compiles to more than ${PATTERN_PROGRAM} instructions; use smaller repetition counts`);
  }
  return { source, matches: (value) => program.matches(value) };
}
