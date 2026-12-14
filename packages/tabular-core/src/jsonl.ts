// JSON Lines: one JSON object per line. Lines end with LF or CRLF; empty lines are skipped. A refusal names the
// line number, never its content (the platform parser's own message quotes the input and is not passed on).
import { TabularError } from './errors.js';
import { LIMITS } from './limits.js';
import { jsonDepth } from './normalize.js';

/** Nesting a row may have: the object itself and a `json` value inside it. */
const LINE_DEPTH = LIMITS.jsonDepth + 1;

export class JsonlParser {
  private rest = '';
  private line = 0;

  /** Parses the next piece of text; returns the objects of the lines it completed. */
  push(text: string): Record<string, unknown>[] {
    const lines = (this.rest + text).split('\n');
    this.rest = lines.pop()!;
    if (this.rest.length > LIMITS.recordBytes)
      throw this.error(this.line + 1, `a line over ${LIMITS.recordBytes} characters`);
    return lines.flatMap((line) => this.parse(line));
  }

  end(): Record<string, unknown>[] {
    const last = this.rest;
    this.rest = '';
    return last.length > 0 ? this.parse(last) : [];
  }

  private error(line: number, rule: string): TabularError {
    return new TabularError('INPUT_INVALID', `JSONL line ${line}: ${rule}`);
  }

  private parse(raw: string): Record<string, unknown>[] {
    this.line += 1;
    const text = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (text.trim() === '') return [];
    if (text.length > LIMITS.recordBytes) throw this.error(this.line, `a line over ${LIMITS.recordBytes} characters`);
    if (jsonDepth(text) > LINE_DEPTH) throw this.error(this.line, `nested deeper than ${LINE_DEPTH}`);
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      throw this.error(this.line, 'not JSON');
    }
    if (typeof value !== 'object' || value === null || Array.isArray(value))
      throw this.error(this.line, 'not an object');
    return [value as Record<string, unknown>];
  }

  /** The number of the last line read (for row errors: a row's ordinal counts objects, not lines). */
  get lineNumber(): number {
    return this.line;
  }
}
