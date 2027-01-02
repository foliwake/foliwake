// The elements, attributes and text of an SVG, read strictly and once from the first character to the last. It is no
// general XML parser: what it does not know it refuses, so that a browser never finds more in a file than was looked at
// here. It expands nothing and fetches nothing: a document type with definitions of its own is refused, and so is every
// entity but the five of XML.
import type { SvgText } from './decode.js';
import { SvgRefusal, quoted } from './refusal.js';

/** Told of a document in its order. What one of these throws ends the reading. */
export interface SvgReader {
  open(element: SvgElement): void;
  /** Text and CDATA inside an element, with its references resolved. */
  text(text: string): void;
  close(): void;
}

export interface SvgElement {
  /** As it is written, with its prefix. */
  name: string;
  /** By their written names, with the references in their values resolved. */
  attributes: ReadonlyMap<string, string>;
  /** Where it stands in the text, for `lineAt`. */
  at: number;
}

interface OpenElement {
  name: string;
  /** The prefixes of names that are declared here or around it. */
  prefixes: ReadonlySet<string>;
}

/** Deeper than any drawing program writes, and as deep as a browser's own parser may go. */
const DEPTH_MAX = 256;

const NAME = /[A-Za-z_][\w.-]*(?::[A-Za-z_][\w.-]*)?/y;
const SPACE = /[ \t\r\n]*/y;
const NO_XML_CHARACTER = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/;
const DOCTYPE = /<!DOCTYPE[ \t\r\n]+[\w:.-]+(?:[ \t\r\n]+(?:"[^"<]*"|'[^'<]*'|PUBLIC|SYSTEM))*[ \t\r\n]*/y;
const REFERENCE = /&(?:(amp|lt|gt|quot|apos)|#(\d{1,7})|#x([0-9a-fA-F]{1,6}));/y;
const NAMED: Readonly<Record<string, string>> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

const isSpace = (text: string): boolean => !/[^ \t\r\n]/.test(text);

/** The line a place in the text is on, from 1. */
export const lineAt = (text: string, at: number): number => text.slice(0, at).split(/\r\n|\r|\n/).length;

/** The prefix of a written name; null without one. */
function prefixOf(name: string): string | null {
  const colon = name.indexOf(':');
  return colon === -1 ? null : name.slice(0, colon);
}

function isCharacter(code: number): boolean {
  const isSurrogate = code >= 0xd800 && code <= 0xdfff;
  return code <= 0x10ffff && !isSurrogate && !NO_XML_CHARACTER.test(String.fromCodePoint(code));
}

class Scanner {
  private readonly source: string;
  private at: number;
  private hasDoctype = false;
  private hasRoot = false;
  private readonly open: OpenElement[] = [];

  constructor(
    { text, from }: SvgText,
    private readonly reader: SvgReader,
  ) {
    this.source = text;
    this.at = from;
  }

  run(): void {
    const { source } = this;
    const bad = NO_XML_CHARACTER.exec(source);
    if (bad) this.refuse('it has a character that no XML text may have', bad.index);
    while (this.at < source.length) this.step();
    if (this.open.length > 0) this.refuse(`its element ${this.open.at(-1)!.name} is not closed`);
    if (!this.hasRoot) this.refuse('it has no element');
  }

  private refuse(why: string, at = this.at): never {
    throw new SvgRefusal(why, lineAt(this.source, at));
  }

  private step(): void {
    const { source, at } = this;
    if (source[at] !== '<') return this.characters();
    if (source.startsWith('<!--', at)) return this.comment();
    if (source.startsWith('<![CDATA[', at)) return this.cdata();
    if (source.startsWith('<!', at)) return this.doctype();
    if (source.startsWith('<?', at)) return this.instruction();
    return source[at + 1] === '/' ? this.endTag() : this.startTag();
  }

  /** The place after the next `mark`. */
  private endOf(mark: string, otherwise: string): number {
    const found = this.source.indexOf(mark, this.at);
    return found === -1 ? this.refuse(otherwise) : found + mark.length;
  }

  private match(pattern: RegExp): string | null {
    pattern.lastIndex = this.at;
    const [found = null] = pattern.exec(this.source) ?? [];
    if (found !== null) this.at += found.length;
    return found;
  }

  private characters(): void {
    const next = this.source.indexOf('<', this.at);
    const end = next === -1 ? this.source.length : next;
    const text = this.source.slice(this.at, end);
    if (this.open.length > 0) {
      if (text.includes(']]>')) this.refuse('it has "]]>" in a text');
      this.reader.text(this.resolved(text, this.at));
    } else if (!isSpace(text)) {
      this.refuse('it has text outside its svg element; is it an SVG file?');
    }
    this.at = end;
  }

  private comment(): void {
    const end = this.source.indexOf('--', this.at + 4);
    if (end === -1 || this.source[end + 2] !== '>') this.refuse('it has a comment that does not end rightly');
    this.at = end + 3;
  }

  private cdata(): void {
    if (this.open.length === 0) this.refuse('it has text outside its svg element');
    const from = this.at + '<![CDATA['.length;
    const end = this.endOf(']]>', 'it has a CDATA section that does not end');
    this.reader.text(this.source.slice(from, end - ']]>'.length));
    this.at = end;
  }

  private doctype(): void {
    const from = this.at;
    const isInPlace = !this.hasRoot && !this.hasDoctype;
    if (!isInPlace || this.match(DOCTYPE) === null) this.refuse('it has a declaration that is not known here', from);
    if (this.source[this.at] === '[') {
      this.refuse('it defines entities of its own. Export it as plain SVG, without the data of the drawing program');
    }
    if (this.source[this.at] !== '>') this.refuse('its document type is damaged', from);
    this.at += 1;
    this.hasDoctype = true;
  }

  /** Notes of drawing programs, which nobody acts on; those of XML itself may name a style sheet. */
  private instruction(): void {
    if (/^<\?xml/i.test(this.source.slice(this.at, this.at + 5))) this.refuse('it has an XML instruction');
    this.at = this.endOf('?>', 'it has an instruction that does not end');
  }

  private endTag(): void {
    const from = this.at;
    this.at += 2;
    const name = this.match(NAME);
    this.match(SPACE);
    const isRight = name !== null && name === this.open.at(-1)?.name && this.source[this.at] === '>';
    if (!isRight) this.refuse('it has an end tag that closes nothing', from);
    this.at += 1;
    this.open.pop();
    this.reader.close();
  }

  private startTag(): void {
    const at = this.at;
    if (this.hasRoot && this.open.length === 0) this.refuse('it has more than one outer element');
    this.at += 1;
    const name = this.match(NAME) ?? this.refuse('it has a "<" that begins no element', at);
    const attributes = this.attributes();
    const isEmpty = this.source[this.at] === '/';
    if (isEmpty) this.at += 1;
    if (this.source[this.at] !== '>') this.refuse(`its element ${name} is damaged`);
    this.at += 1;
    this.hasRoot = true;
    this.enter({ name, prefixes: this.prefixesOf(name, attributes, at) }, at);
    this.reader.open({ name, attributes, at });
    if (!isEmpty) return;
    this.open.pop();
    this.reader.close();
  }

  private enter(element: OpenElement, at: number): void {
    this.open.push(element);
    if (this.open.length > DEPTH_MAX) this.refuse(`it nests more than ${DEPTH_MAX} elements in each other`, at);
  }

  private attributes(): Map<string, string> {
    const found = new Map<string, string>();
    for (;;) {
      const space = this.match(SPACE);
      const from = this.at;
      const name = this.match(NAME);
      if (name === null) return found;
      if (space === '') this.refuse(`its attribute ${name} follows without a space`, from);
      if (found.has(name)) this.refuse(`an element has the attribute ${name} twice`, from);
      found.set(name, this.value(name));
    }
  }

  private value(name: string): string {
    this.match(SPACE);
    const hasValue = this.source[this.at] === '=';
    if (hasValue) this.at += 1;
    this.match(SPACE);
    const quote = this.source[this.at];
    if (!hasValue || (quote !== '"' && quote !== "'")) this.refuse(`its attribute ${name} has no value in quotes`);
    const from = this.at + 1;
    const end = this.source.indexOf(quote!, from);
    const written = end === -1 ? null : this.source.slice(from, end);
    if (written === null || written.includes('<')) this.refuse(`the value of its attribute ${name} does not end`);
    this.at = end + 1;
    return this.resolved(written!, from);
  }

  /** A browser stops at a prefix that nobody declared, and shows nothing. */
  private prefixesOf(element: string, attributes: ReadonlyMap<string, string>, at: number): ReadonlySet<string> {
    const names = [...attributes.keys()];
    const declared = names.filter((name) => name.startsWith('xmlns:')).map((name) => name.slice('xmlns:'.length));
    const around = this.open.at(-1)?.prefixes ?? new Set(['xml', 'xmlns']);
    const prefixes = declared.length === 0 ? around : new Set([...around, ...declared]);
    for (const name of [element, ...names]) {
      const prefix = prefixOf(name);
      if (prefix !== null && !prefixes.has(prefix)) this.refuse(`it uses the prefix "${prefix}:" undeclared`, at);
    }
    return prefixes;
  }

  /** The text with its references resolved; `at`: where it begins. */
  private resolved(text: string, at: number): string {
    let from = text.indexOf('&');
    if (from === -1) return text;
    const pieces: string[] = [text.slice(0, from)];
    while (from !== -1) {
      REFERENCE.lastIndex = from;
      const match = REFERENCE.exec(text);
      const next = match ? from + match[0].length : from;
      const character = match ? characterOf(match) : null;
      if (character === null)
        this.refuse(`it uses an unknown entity: ${quoted(text.slice(from, from + 12))}`, at + from);
      from = text.indexOf('&', next);
      pieces.push(character!, text.slice(next, from === -1 ? undefined : from));
    }
    return pieces.join('');
  }
}

/** The character a reference stands for; null for a number that is none. */
function characterOf([, named, decimal, hex]: RegExpExecArray): string | null {
  if (named !== undefined) return NAMED[named]!;
  const code = decimal === undefined ? Number.parseInt(hex!, 16) : Number(decimal);
  return isCharacter(code) ? String.fromCodePoint(code) : null;
}

/** Reads a document to its end, or fails with an `SvgRefusal`: of its own, or of `reader`. */
export function scanSvg(text: SvgText, reader: SvgReader): void {
  new Scanner(text, reader).run();
}
