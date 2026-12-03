// Test helpers for Google Docs documents in a google-drive-markdown folder (`docs: read`). TEST-ONLY.
//
// - makeDocsDrive: the fake Drive of helpers.js plus Docs v1 `documents.get` and Google's image host, with
//   synthetic answers shaped like the documented Docs API (body.content, paragraphs with textRun elements,
//   paragraphStyle.namedStyleType / headingId, bullets and lists, tables, inlineObjects with contentUri,
//   revisionId; `fields=revisionId` answers the revisionId alone; `revisionId: null` on a file: none given).
// - DocBuilder: writes such a document JSON paragraph by paragraph, so a fixture reads like the lesson it
//   was taken from.
import { createHash } from 'node:crypto';

import { DOC_MIME, makeDrive } from './helpers.js';

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/**
 * The fake Google over a DriveTree whose documents carry `doc` (the Docs JSON) and `version`. Images are
 * served from `tree.images` (contentUri → bytes). Returns makeDrive's object with `docReads()`.
 * @param {import('./helpers.js').DriveTree & { images?: Record<string, Uint8Array> }} tree
 * @param {any} sa
 */
export function makeDocsDrive(tree, sa) {
  const drive = makeDrive(tree, sa);
  const docReads = [];
  const fetch = async (url, init = {}) => {
    const u = new URL(url);
    if (u.hostname.endsWith('.googleusercontent.com')) return imageAnswer(tree, url, init);
    if (u.hostname !== 'docs.googleapis.com') return drive.fetch(url, init);
    const auth = Object.entries(init.headers ?? {}).find(([k]) => k.toLowerCase() === 'authorization')?.[1];
    if (!drive.tokens().some((t) => auth === `Bearer ${t}`)) return json(401, { error: { code: 401, message: 'auth' } });
    tree.onRequest?.({ url, method: init.method ?? 'GET', headers: init.headers ?? {} });
    const id = decodeURIComponent(u.pathname.replace('/v1/documents/', ''));
    docReads.push({ id, query: Object.fromEntries(u.searchParams) });
    const file = tree.files[id];
    if (!file || file.mimeType !== DOC_MIME || file.trashed) return json(404, { error: { code: 404, message: 'not found' } });
    const revision = docRevision(file);
    if (u.searchParams.get('fields') === 'revisionId') return json(200, revision);
    return json(200, { ...file.doc, documentId: id, ...revision });
  };
  return { ...drive, fetch, docReads: () => docReads };
}

/**
 * The Docs `revisionId` field of a fake document: `file.revisionId` when a test sets one, none when it is
 * null (Google gives it only to readers with edit access), else a digest of the content, so every edit of
 * `file.doc` gives a new id at once (as Google does) while Drive's `version` lags.
 * @param {{ doc?: unknown, revisionId?: string | null }} file
 * @returns {{ revisionId?: string }}
 */
function docRevision(file) {
  if (file.revisionId === null) return {};
  if (typeof file.revisionId === 'string') return { revisionId: file.revisionId };
  const digest = createHash('sha256').update(JSON.stringify(file.doc ?? null)).digest('base64url');
  return { revisionId: `ALm${digest.slice(0, 24)}` };
}

/** @param {any} tree @param {string} url @param {RequestInit} init */
function imageAnswer(tree, url, init) {
  const auth = Object.keys(init.headers ?? {}).some((k) => k.toLowerCase() === 'authorization');
  if (auth) throw new Error('image URLs are fetched without the access token');
  const bytes = tree.images?.[url];
  if (!bytes) return new Response('not found', { status: 404 });
  return new Response(bytes, { status: 200, headers: { 'content-type': 'image/png', 'content-length': String(bytes.byteLength) } });
}

/** A text run; `style`: { bold, italic, mono, link }. */
export const run = (text, style = {}) => {
  const textStyle = {};
  if (style.bold) textStyle.bold = true;
  if (style.italic) textStyle.italic = true;
  if (style.mono) textStyle.weightedFontFamily = { fontFamily: 'Courier New', weight: 400 };
  if (style.link) textStyle.link = { url: style.link };
  return { textRun: { content: text, textStyle } };
};

/** A paragraph of `parts` (strings or runs); `style`: namedStyleType, `extra`: more paragraph keys. */
export function paragraph(parts, style = 'NORMAL_TEXT', extra = {}) {
  const elements = parts.map((p) => (typeof p === 'string' ? run(p) : p));
  const last = elements[elements.length - 1];
  if (last?.textRun) last.textRun = { ...last.textRun, content: `${last.textRun.content}\n` };
  else elements.push(run('\n'));
  return { paragraph: { elements, paragraphStyle: { namedStyleType: style, ...(extra.paragraphStyle ?? {}) }, ...extra.paragraph } };
}

/** A bulleted paragraph (for a table cell): `level` is the nesting, `listId` names its list. */
export function bulletParagraph(parts, level = 0, listId = 'kix.cell') {
  return paragraph(parts, 'NORMAL_TEXT', { paragraph: { bullet: { listId, nestingLevel: level } } });
}

/**
 * Builds a Docs API document. Every method appends to the body (or, with `into`, to a cell's content array)
 * and returns the builder.
 */
export class DocBuilder {
  constructor() {
    this.content = [];
    this.inlineObjects = {};
    this.lists = {};
    this.objects = 0;
    this.tabs = null;
  }

  title(text) {
    this.content.push(paragraph([text], 'TITLE'));
    return this;
  }

  subtitle(text) {
    this.content.push(paragraph([text], 'SUBTITLE'));
    return this;
  }

  /** A heading paragraph; `headingId` as Docs gives it (h.xxxx). */
  heading(level, parts, headingId = null) {
    const extra = headingId ? { paragraphStyle: { headingId } } : {};
    this.content.push(paragraph(Array.isArray(parts) ? parts : [parts], `HEADING_${level}`, extra));
    return this;
  }

  text(...parts) {
    this.content.push(paragraph(parts));
    return this;
  }

  /** A bulleted list: items are parts arrays or strings; `[level, parts]` nests. */
  bullets(items, { ordered = false, into = this.content } = {}) {
    const listId = `kix.list${Object.keys(this.lists).length + 1}`;
    const glyph = ordered ? { glyphType: 'DECIMAL' } : { glyphSymbol: '●' };
    this.lists[listId] = { listProperties: { nestingLevels: [glyph, { glyphSymbol: '○' }, { glyphSymbol: '■' }] } };
    for (const item of items) {
      const [level, parts] = Array.isArray(item) && typeof item[0] === 'number' ? item : [0, item];
      const bullet = { listId, nestingLevel: level };
      into.push(paragraph(Array.isArray(parts) ? parts : [parts], 'NORMAL_TEXT', { paragraph: { bullet } }));
    }
    return this;
  }

  /** An inline image element (for a paragraph); registers its inline object. */
  image(uri, alt = '') {
    this.objects += 1;
    const id = `kix.img${this.objects}`;
    const imageProperties = { contentUri: uri };
    this.inlineObjects[id] = { objectId: id, inlineObjectProperties: { embeddedObject: { description: alt, imageProperties } } };
    return { inlineObjectElement: { inlineObjectId: id } };
  }

  /** A paragraph that is one image. */
  picture(uri, alt = '', into = this.content) {
    into.push(paragraph([this.image(uri, alt)]));
    return this;
  }

  /** A table: rows of cells; a cell is an array of structural elements (use cell()). */
  table(rows) {
    const tableRows = rows.map((cells) => ({ tableCells: cells.map((content) => ({ content: toCell(content) })) }));
    this.content.push({ table: { rows: rows.length, columns: rows[0]?.length ?? 0, tableRows } });
    return this;
  }

  /** A document with a second tab (an error case). */
  withSecondTab() {
    this.tabs = 2;
    return this;
  }

  /** The documents.get answer (includeTabsContent=true: one tab holds the body). */
  json() {
    const documentTab = { body: { content: this.content }, inlineObjects: this.inlineObjects, lists: this.lists };
    const tabs = [{ tabProperties: { tabId: 't.0', title: 'Tab 1' }, documentTab }];
    if (this.tabs === 2) tabs.push({ tabProperties: { tabId: 't.1', title: 'Tab 2' }, documentTab: { body: { content: [] } } });
    return { title: 'ignored', tabs };
  }
}

/** A cell's content: a string is one paragraph, an array holds paragraphs (strings or element objects). */
function toCell(content) {
  if (typeof content === 'string') return [paragraph([content])];
  return content.map((c) => (typeof c === 'string' ? paragraph([c]) : c));
}
