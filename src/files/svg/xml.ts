// The one place that knows the XML parser. `saxes` refuses what is not well formed, resolves namespaces, expands no
// entity but the five of XML and fetches nothing. Here is what it leaves open: the document type, whose content it does
// not look at, names with a colon in a wrong place, and names of namespaces that would cost too much to compare.
import { type SaxesAttributeNS, SaxesParser, type SaxesTagNS, type XMLDecl } from 'saxes';

import { declaredProblem } from './decode.js';
import { SvgRefusal, quoted } from './refusal.js';

export interface XmlElement {
  /** Without its prefix. */
  local: string;
  uri: string;
  attributes: XmlAttribute[];
  /** Where it begins in the text, for `lineAt`. */
  at: number;
}

export interface XmlAttribute {
  /** As it is written, with its prefix. */
  name: string;
  local: string;
  /** Empty without a prefix. */
  uri: string;
  /** With its references resolved. */
  value: string;
  /** Where its value ends in the text. */
  end: number;
}

/** Told of a document in its order. What one of these throws ends the reading. */
export interface XmlReader {
  open(element: XmlElement): void;
  /** Text and CDATA inside an element, with references resolved; `end`: where it ends in the document. */
  text(text: string, end: number): void;
  close(): void;
}

/** The line a place in the text is on, from 1. */
export const lineAt = (text: string, at: number): number => text.slice(0, at).split(/\r\n|\r|\n/).length;

const NOT_XML = 'it is not well-formed XML';

const S = '[ \\t\\r\\n]';
const PUBLIC_ID = `(?:"[\\w \\r\\n'()+,./:=?;!*#@$%-]*"|'[\\w \\r\\n()+,./:=?;!*#@$%-]*')`;
const SYSTEM_ID = `(?:"[^"]*"|'[^']*')`;
/** A document type that only names where its definitions are. No browser fetches them. */
const DOCTYPE = new RegExp(
  `^${S}+[A-Za-z_:][\\w:.-]*(?:${S}+(?:SYSTEM|PUBLIC${S}+${PUBLIC_ID})${S}+${SYSTEM_ID})?${S}*$`,
);

/** Each prefixed name is compared with the whole name of its namespace: a long one, used often, would take minutes. */
const NAMESPACE_MAX = 256;

/** What a name may not begin with, though it may go on with it. */
const NO_NAME_BEGINS = /^[-.\d\u00b7\u0300-\u036f\u203f\u2040]/;

class Document {
  private readonly parser = new SaxesParser({ xmlns: true, position: false });
  private attributes: XmlAttribute[] = [];
  private begin = 0;

  constructor(
    private readonly source: string,
    private readonly reader: XmlReader,
  ) {}

  read(): void {
    const { parser, reader } = this;
    parser.on('error', ({ message }) => this.refuse(`${NOT_XML}: ${quoted(message.replace(/\.$/, ''))}`));
    parser.on('xmldecl', (declaration) => this.declaration(declaration));
    parser.on('doctype', (written) => this.doctype(written));
    parser.on('processinginstruction', ({ target }) => this.instruction(target));
    parser.on('opentagstart', () => this.begins());
    parser.on('attribute', (attribute) => this.attribute(attribute as SaxesAttributeNS));
    parser.on('opentag', (tag) => this.opens(tag));
    parser.on('closetag', () => reader.close());
    parser.on('text', (text) => reader.text(text, parser.position));
    parser.on('cdata', (text) => reader.text(text, parser.position));
    parser.write(this.source).close();
  }

  private refuse(why: string, at = this.parser.position - 1): never {
    throw new SvgRefusal(why, lineAt(this.source, at));
  }

  private declaration({ version, encoding = 'utf-8' }: XMLDecl): void {
    if (version !== '1.0') this.refuse('it is not XML 1.0');
    const problem = declaredProblem(encoding, this.source);
    if (problem !== null) this.refuse(problem);
  }

  private doctype(written: string): void {
    if (DOCTYPE.test(written)) return;
    const hasOwn = written.includes('[');
    const own = 'it defines entities of its own. Export it as plain SVG, without the data of the drawing program';
    const at = this.source.lastIndexOf('<!DOCTYPE', this.parser.position);
    this.refuse(hasOwn ? own : 'its document type is not well formed', at);
  }

  /** Notes of drawing programs, which nobody acts on, are taken; an instruction of XML may name a style sheet. */
  private instruction(target: string): void {
    if (/^xml/i.test(target)) this.refuse(`it has an XML instruction (${quoted(target)})`);
  }

  private begins(): void {
    this.attributes = [];
    this.begin = this.parser.position - 1;
  }

  private attribute(attribute: SaxesAttributeNS): void {
    const { name, prefix, local, value } = attribute;
    const isDeclaration = prefix === 'xmlns' || name === 'xmlns';
    if (isDeclaration && value.length > NAMESPACE_MAX) this.refuse('the name of a namespace in it is too long');
    // The parser forgives these spaces, and a browser takes them for a part of the name.
    if (isDeclaration && value !== value.trim()) this.refuse('the name of a namespace in it has spaces around it');
    this.checkLocal(local);
    this.attributes.push({ name, local, uri: '', value, end: this.parser.position });
  }

  private opens({ local, uri, attributes }: SaxesTagNS): void {
    this.checkLocal(local);
    for (const attribute of this.attributes) attribute.uri = attributes[attribute.name]!.uri;
    this.reader.open({ local, uri, attributes: this.attributes, at: this.begin });
  }

  private checkLocal(local: string): void {
    if (NO_NAME_BEGINS.test(local)) this.refuse(`${NOT_XML}: ${quoted(local)} is no name`);
  }
}

/** Reads a document to its end, or fails with an `SvgRefusal`: of its own, or of `reader`. */
export const readXml = (text: string, reader: XmlReader): void => new Document(text, reader).read();
