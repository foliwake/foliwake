// A streaming CSV parser (RFC 4180): text in, records out. Quoted fields may hold the delimiter, quotes ("") and
// line breaks; records end with LF or CRLF; a byte order mark at the start is dropped. Every field of every record
// is held to the field and record limits (UTF-8 bytes) while it is read, whether a column uses it or not. A refusal
// names the record number, never its content.
import { TabularError } from './errors.js';
import { LIMITS } from './limits.js';

function utf8Bytes(c: string): number {
  const code = c.charCodeAt(0);
  return code < 0x80 ? 1 : code < 0x800 || (code >= 0xd800 && code <= 0xdfff) ? 2 : 3;
}

export type CsvDelimiter = ',' | ';' | '\t';

const enum State {
  FieldStart,
  Unquoted,
  Quoted,
  QuoteInQuoted,
  CarriageReturn,
}

export class CsvParser {
  private state = State.FieldStart;
  private field = '';
  private record: string[] = [];
  private recordBytes = 0;
  private fieldBytes = 0;
  private started = false;
  private records = 0;

  private line = 1;

  constructor(
    private readonly delimiter: CsvDelimiter = ',',
    private readonly physicalLines = false,
  ) {}

  /** Parses the next piece of text; returns the records it completed. */
  push(text: string): string[][] {
    const out: string[][] = [];
    let start = 0;
    if (!this.started && text.length > 0) {
      this.started = true;
      if (text.charCodeAt(0) === 0xfeff) start = 1;
    }
    for (let i = start; i < text.length; i += 1) {
      this.step(text[i]!, out);
      if (this.physicalLines && text[i] === '\n') this.line += 1;
    }
    return out;
  }

  /** Ends the input; returns the last record when the text did not end with a line break. */
  end(): string[][] {
    if (this.state === State.Quoted) throw this.error('a quoted field is not closed');
    if (this.state === State.CarriageReturn) throw this.error('a carriage return without a line feed');
    const out: string[][] = [];
    if (this.state !== State.FieldStart || this.record.length > 0) this.endRecord(out);
    return out;
  }

  private error(rule: string): TabularError {
    if (this.physicalLines) return new TabularError('INPUT_INVALID', `CSV line ${this.line}: ${rule}`);
    return new TabularError('INPUT_INVALID', `CSV record ${this.records + 1}: ${rule}`);
  }

  /** Counts one character (UTF-16 unit) of the raw record, in UTF-8 bytes (a surrogate pair is 4). */
  private count(c: string): void {
    this.recordBytes += utf8Bytes(c);
    if (this.recordBytes > LIMITS.recordBytes) throw this.error(`a record over ${LIMITS.recordBytes} bytes`);
  }

  /** Adds one character to the field's content (no quote, delimiter or line break counts here). */
  private append(c: string): void {
    this.fieldBytes += utf8Bytes(c);
    if (this.fieldBytes > LIMITS.fieldBytes) throw this.error(`a field over ${LIMITS.fieldBytes} bytes`);
    this.field += c;
  }

  private step(c: string, out: string[][]): void {
    this.count(c);
    switch (this.state) {
      case State.FieldStart:
        return this.atFieldStart(c, out);
      case State.Unquoted:
        return this.inUnquoted(c, out);
      case State.Quoted:
        if (c === '"') this.state = State.QuoteInQuoted;
        else this.append(c);
        return;
      case State.QuoteInQuoted:
        return this.afterQuote(c, out);
      case State.CarriageReturn:
        if (c !== '\n') throw this.error('a carriage return without a line feed');
        this.endRecord(out);
    }
  }

  private atFieldStart(c: string, out: string[][]): void {
    if (c === '"') this.state = State.Quoted;
    else this.inUnquoted(c, out);
  }

  private inUnquoted(c: string, out: string[][]): void {
    if (c === this.delimiter) return this.endField();
    if (c === '\n') return this.endRecord(out);
    if (c === '\r') {
      this.state = State.CarriageReturn;
      return;
    }
    if (c === '"') throw this.error('a quote inside an unquoted field');
    this.append(c);
    this.state = State.Unquoted;
  }

  private afterQuote(c: string, out: string[][]): void {
    if (c === '"') {
      this.append('"');
      this.state = State.Quoted;
    } else if (c === this.delimiter) this.endField();
    else if (c === '\n') this.endRecord(out);
    else if (c === '\r') this.state = State.CarriageReturn;
    else throw this.error('text after a closing quote');
  }

  private endField(): void {
    this.record.push(this.field);
    this.field = '';
    this.fieldBytes = 0;
    this.state = State.FieldStart;
    if (this.record.length > LIMITS.fieldsPerRow) throw this.error(`more than ${LIMITS.fieldsPerRow} fields`);
  }

  private endRecord(out: string[][]): void {
    this.endField();
    out.push(this.record);
    this.record = [];
    this.recordBytes = 0;
    this.records += 1;
  }
}
