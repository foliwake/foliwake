// JSON input without ambiguity (dataset documents, JSONL rows, JSON in CSV cells):
// - a member name that appears twice in one object (after unescaping) is refused, at every depth, before the text
//   is parsed (JSON.parse would silently keep the last one, so two "is_public" members could publish a row);
// - numbers keep the text they were written with (JsonNumber), so integers and decimals are checked as written,
//   never after a rounding to a double.
// Refusals name the rule only, never a member name or a value.

/** A number as written in the input; its double is taken only when it is exactly what was written. */
export class JsonNumber {
  constructor(readonly source: string) {}
}

export class JsonTextProblem extends Error {}

export interface ScanLimits {
  /** Members of the top-level object (rows: 256). */
  maxFields?: number;
  /** UTF-8 bytes of one top-level member's value (rows: 65 536). */
  maxFieldBytes?: number;
  /** Nesting depth, checked before a container is opened. */
  maxDepth?: number;
}

/** UTF-8 bytes of `text[start, end)`. */
export function utf8Length(text: string, start = 0, end = text.length): number {
  let bytes = 0;
  for (let i = start; i < end; i += 1) {
    const c = text.charCodeAt(i);
    bytes += c < 0x80 ? 1 : c < 0x800 ? 2 : c >= 0xd800 && c <= 0xdfff ? 2 : 3;
  }
  return bytes;
}

/** The end (exclusive) of the string literal that starts at `start` (a quote). */
function stringEnd(text: string, start: number): number {
  for (let i = start + 1; i < text.length; i += 1) {
    const c = text.charCodeAt(i);
    if (c === 0x5c) i += 1;
    else if (c === 0x22) return i + 1;
  }
  return text.length;
}

interface Frame {
  object: boolean;
  names: Set<string> | null;
  /** In an object: the next string is a member name. */
  expectName: boolean;
}

class Scanner {
  private readonly stack: Frame[] = [];
  private topMembers = 0;
  private topValueStart = -1;

  constructor(
    private readonly text: string,
    private readonly limits: ScanLimits,
  ) {}

  run(): void {
    for (let i = 0; i < this.text.length; i += 1) i = this.step(i);
    this.closeTopValue(this.text.length);
  }

  private step(i: number): number {
    // A field's characters are a lower bound of its UTF-8 bytes: a field already longer is refused at once, before
    // its member names are collected.
    const max = this.limits.maxFieldBytes;
    if (max !== undefined && this.topValueStart >= 0 && i - this.topValueStart > max) {
      throw new JsonTextProblem(`a field over ${max} bytes`);
    }
    const c = this.text[i]!;
    if (c === '"') return this.string(i);
    if (c === '{' || c === '[') this.open(c === '{');
    else if (c === '}' || c === ']') this.close(i);
    else if (c === ',') this.comma(i);
    return i;
  }

  private string(i: number): number {
    const end = stringEnd(this.text, i);
    const frame = this.stack[this.stack.length - 1];
    if (frame?.object && frame.expectName) {
      this.name(frame, this.text.slice(i, end));
      if (this.stack.length === 1) this.topValueStart = this.text.indexOf(':', end) + 1;
    }
    return end - 1;
  }

  private name(frame: Frame, literal: string): void {
    // A member name is bounded before it is decoded (names are short; a field's limit is the bound).
    const max = this.limits.maxFieldBytes;
    if (max !== undefined && utf8Length(literal) > max) throw new JsonTextProblem(`a member name over ${max} bytes`);
    let decoded: string;
    try {
      decoded = JSON.parse(literal) as string;
    } catch {
      return; // not valid JSON: the parser refuses it next
    }
    if (frame.names!.has(decoded)) throw new JsonTextProblem('a member name appears twice in one object');
    frame.names!.add(decoded);
    frame.expectName = false;
    if (this.stack.length === 1) this.countTopMember();
  }

  private countTopMember(): void {
    this.topMembers += 1;
    if (this.limits.maxFields !== undefined && this.topMembers > this.limits.maxFields) {
      throw new JsonTextProblem(`more than ${this.limits.maxFields} fields`);
    }
  }

  private open(object: boolean): void {
    if (this.limits.maxDepth !== undefined && this.stack.length >= this.limits.maxDepth) {
      throw new JsonTextProblem(`nested deeper than ${this.limits.maxDepth}`);
    }
    this.stack.push({ object, names: object ? new Set() : null, expectName: object });
  }

  /** A closing delimiter must close the open container of its kind: nothing unbalanced gets further. */
  private close(i: number): void {
    const frame = this.stack[this.stack.length - 1];
    if (frame === undefined || frame.object !== (this.text[i] === '}')) throw new JsonTextProblem('not JSON');
    if (this.stack.length === 1) this.closeTopValue(i);
    this.stack.pop();
  }

  private comma(i: number): void {
    const frame = this.stack[this.stack.length - 1];
    if (frame === undefined) return;
    if (this.stack.length === 1) this.closeTopValue(i);
    if (frame.object) frame.expectName = true;
  }

  /** At depth 1 of an object, a member's value ends at `end`: its size is checked. */
  private closeTopValue(end: number): void {
    const max = this.limits.maxFieldBytes;
    if (this.topValueStart < 0 || max === undefined) return;
    if (utf8Length(this.text, this.topValueStart, end) > max) throw new JsonTextProblem(`a field over ${max} bytes`);
    this.topValueStart = -1;
  }
}

/** Checks JSON text for duplicate member names and, for a top-level object, its field count and field sizes. */
export function scanJsonText(text: string, limits: ScanLimits = {}): void {
  new Scanner(text, limits).run();
}

/** Parses JSON text (already scanned) with every number kept as a JsonNumber. */
export function parseJsonKeepingNumbers(text: string): unknown {
  const keep = (_key: string, value: unknown, context?: { source?: string }) =>
    typeof value === 'number' ? new JsonNumber(context?.source ?? String(value)) : value;
  return JSON.parse(text, keep as (key: string, value: unknown) => unknown) as unknown;
}

/** The index of the last digit that is not 0 (−1 for none): one backward scan. */
function lastNonZero(digits: string): number {
  let i = digits.length - 1;
  while (i >= 0 && digits.charCodeAt(i) === 0x30) i -= 1;
  return i;
}

/** Sign, significant digits and exponent of a decimal number text (`-0.0120e3` → `-`, `12`, `0`). */
function decimalParts(text: string): { negative: boolean; digits: string; exponent: number } {
  const match = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(text);
  if (match === null) return { negative: false, digits: 'x', exponent: Number.NaN };
  const [, sign, whole, fraction = '', exp = '0'] = match;
  let digits = `${whole}${fraction}`.replace(/^0+/, '');
  let exponent = Number(exp) - fraction.length;
  const trimmed = digits.slice(0, lastNonZero(digits) + 1);
  exponent += digits.length - trimmed.length;
  digits = trimmed;
  return { negative: sign === '-' && digits !== '', digits, exponent: digits === '' ? 0 : exponent };
}

/** The double of `source` when it is exactly the decimal written (the same digits as its shortest form); else null. */
export function exactNumber(source: string): number | null {
  const value = Number(source);
  if (!Number.isFinite(value) || Object.is(value, -0)) return null;
  const written = decimalParts(source);
  const shortest = decimalParts(String(value));
  const same = written.negative === shortest.negative && written.digits === shortest.digits;
  return same && written.exponent === shortest.exponent ? value : null;
}
