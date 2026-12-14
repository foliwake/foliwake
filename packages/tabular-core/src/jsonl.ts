// JSON Lines: one JSON object per line, lines end with LF or CRLF; the input may end with one line break. Before a
// line is parsed: its UTF-8 size, its depth, duplicate member names at every depth, its field count and each
// field's UTF-8 size; numbers are kept as written. A refusal names the line number, never its content (the
// platform parser's own message quotes the input and is not passed on).
import { TabularError } from './errors.js';
import { JsonNumber, JsonTextProblem, parseJsonKeepingNumbers, scanJsonText, utf8Length } from './json-text.js';
import { LIMITS } from './limits.js';
import { jsonDepth } from './normalize.js';

/** Nesting a row may have: the object itself and a `json` value inside it. */
const LINE_DEPTH = LIMITS.jsonDepth + 1;

export class JsonlParser {
  private rest = '';
  private restBytes = 0;
  private line = 0;

  /** Parses the next piece of text; returns the objects of the lines it completed. */
  push(text: string): Record<string, unknown>[] {
    const out: Record<string, unknown>[] = [];
    let start = 0;
    for (let end = text.indexOf('\n'); end >= 0; end = text.indexOf('\n', start)) {
      out.push(this.parse(this.rest + text.slice(start, end)));
      this.rest = '';
      this.restBytes = 0;
      start = end + 1;
    }
    this.keep(text.slice(start));
    return out;
  }

  /** Keeps the unfinished end of the text, refusing a line past the record limit before it grows further. */
  /**
   * Keeps the unfinished end of the text, refusing a line past the record limit before it grows further. A carriage
   * return at the end is not counted: it may be the first half of a CRLF split between two pieces.
   */
  private keep(piece: string): void {
    this.restBytes += utf8Length(piece);
    const counted = this.restBytes - ((this.rest + piece).endsWith('\r') ? 1 : 0);
    if (counted > LIMITS.recordBytes) throw this.error(this.line + 1, `a line over ${LIMITS.recordBytes} bytes`);
    this.rest += piece;
  }

  end(): Record<string, unknown>[] {
    const last = this.rest;
    this.rest = '';
    return last.length > 0 ? [this.parse(last)] : [];
  }

  private error(line: number, rule: string): TabularError {
    return new TabularError('INPUT_INVALID', `JSONL line ${line}: ${rule}`);
  }

  private parse(raw: string): Record<string, unknown> {
    this.line += 1;
    const text = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (text.trim() === '') throw this.error(this.line, 'an empty line (each line holds one object)');
    if (utf8Length(text) > LIMITS.recordBytes) throw this.error(this.line, `a line over ${LIMITS.recordBytes} bytes`);
    // The root must be an object before anything is scanned or built (a list or a number is refused at once).
    if (!text.trimStart().startsWith('{')) throw this.error(this.line, 'not an object');
    if (jsonDepth(text) > LINE_DEPTH) throw this.error(this.line, `nested deeper than ${LINE_DEPTH}`);
    const value = this.parseText(text);
    const isObject = typeof value === 'object' && value !== null && !Array.isArray(value);
    if (!isObject || value instanceof JsonNumber) throw this.error(this.line, 'not an object');
    return value as Record<string, unknown>;
  }

  private parseText(text: string): unknown {
    try {
      scanJsonText(text, { maxFields: LIMITS.fieldsPerRow, maxFieldBytes: LIMITS.fieldBytes });
      return parseJsonKeepingNumbers(text);
    } catch (error) {
      if (error instanceof JsonTextProblem) throw this.error(this.line, error.message);
      throw this.error(this.line, 'not JSON');
    }
  }
}
