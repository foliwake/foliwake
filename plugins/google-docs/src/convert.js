// Google Docs (Docs API v1 JSON, one tab) → Foliwake Markdown, with a
// line-range LocationMap back to native document elements. Pure: no I/O.
//
// Supported: Title / Heading 1–6, normal paragraphs, bold/italic, safe links
// (http, https, mailto, tel), soft line breaks, bulleted and numbered lists
// (nested), horizontal rules, inline images, and the named-field component
// table. Every other structure is a
// warning (dropped layout/decoration that carries no author text) or an error
// (author content that would be lost or misrepresented). Author text is always
// escaped: a document cannot inject Markdown syntax, HTML or component fences.

/** @typedef {import('foliwake/plugin-api').Origin} Origin */
/** @typedef {Extract<Origin, { kind: 'element' }>} ElementOrigin */

/**
 * @typedef {object} Issue
 * @property {string} code
 * @property {string} message
 * @property {string | null} fix
 * @property {Origin} origin
 */

/**
 * @typedef {object} ConvertInput
 * @property {string} documentId
 * @property {string | null} tabId
 * @property {any} tab DocumentTab-like: { body, inlineObjects, positionedObjects, lists, headers, footers, footnotes }
 * @property {{ id: string | null, path: string | null, title: string, description: string | null, lang: string | null, mappingIndex: number }} frontMatter
 * @property {ReadonlyMap<string, { name: string }>} images inline object ID → document-relative media name
 */

/**
 * @typedef {object} ConvertOutput
 * @property {string} markdown
 * @property {Array<{ fromLine: number, toLine: number, origin: Origin }>} ranges
 * @property {Issue[]} warnings
 * @property {Issue[]} errors
 * @property {Map<string, Origin>} imageOrigins inline object ID → first origin
 */

import { hardBreaks, spaceAround, trimmedLines } from './blanks.js';
import { inheritedMarks, rawMarks, resolveMarks } from './text-marks.js';
import { isTemporaryAccessUrl } from './urls.js';

const ESCAPE = /[!-/:-@[-`{-~]/g; // every ASCII punctuation character
const SOFT_BREAK = '\u000b';
const SAFE_SCHEMES = new Set(['http:', 'https:', 'mailto:', 'tel:']);
const FIELD_SEGMENT = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const INDEX_SEGMENT = /^[1-9][0-9]{0,3}$/;
const COMPONENT_NAME = /^[a-z][a-z0-9-]*$/;
const HEADING = /** @type {Record<string, number>} */ ({ TITLE: 1, HEADING_1: 1, HEADING_2: 2, HEADING_3: 3, HEADING_4: 4, HEADING_5: 5, HEADING_6: 6 });
const CHIPS = /** @type {Record<string, string>} */ ({
  person: 'person chip',
  richLink: 'smart chip (rich link)',
  dateElement: 'date chip',
  dropdown: 'dropdown chip',
  equation: 'equation',
  footnoteReference: 'footnote',
});

/** Backslash-escapes every ASCII punctuation character (CommonMark §2.4). @param {string} text */
export function escapeText(text) {
  return text.replace(ESCAPE, (/** @type {string} */ c) => `\\${c}`);
}

/** A link destination inside `<…>`: characters that would end or break it are percent-encoded. @param {string} url */
function linkDestination(url) {
  return url.replace(/[<>\\\u0000-\u001f\u007f]/g, (/** @type {string} */ c) => encodeURIComponent(c));
}

/**
 * Inline objects referenced by the tab body (top level and inside table
 * cells), in document order, without duplicates.
 * @param {any} tab
 * @returns {string[]}
 */
export function referencedInlineObjects(tab) {
  /** @type {string[]} */
  const ids = [];
  const visit = (/** @type {any[]} */ content) => {
    for (const element of Array.isArray(content) ? content : []) {
      if (element?.paragraph) {
        for (const pe of element.paragraph.elements ?? []) {
          const id = pe?.inlineObjectElement?.inlineObjectId;
          if (typeof id === 'string' && !ids.includes(id)) ids.push(id);
        }
      } else if (element?.table) {
        for (const row of element.table.tableRows ?? []) for (const cell of row?.tableCells ?? []) visit(cell?.content);
      }
    }
  };
  visit(tab?.body?.content);
  return ids;
}

/**
 * The image an inline object holds, or why it is not a supported image.
 * @param {any} tab
 * @param {string} objectId
 * @returns {{ ok: true, contentUri: string, alt: string } | { ok: false, why: string }}
 */
export function inlineImage(tab, objectId) {
  const embedded = tab?.inlineObjects?.[objectId]?.inlineObjectProperties?.embeddedObject;
  if (!embedded) return { ok: false, why: 'an inline object without content' };
  if (embedded.embeddedDrawingProperties) return { ok: false, why: 'a drawing' };
  if (embedded.linkedContentReference) return { ok: false, why: 'linked content (for example a Sheets chart)' };
  const uri = embedded.imageProperties?.contentUri;
  if (typeof uri !== 'string' || uri === '') return { ok: false, why: 'an image Google does not offer for download' };
  const alt = [embedded.description, embedded.title].find((v) => typeof v === 'string' && v.trim() !== '') ?? '';
  return { ok: true, contentUri: uri, alt: alt.replace(/\s+/g, ' ').trim() };
}

/**
 * @param {ConvertInput} input
 * @returns {ConvertOutput}
 */
export function convertTab(input) {
  const { documentId, tabId, tab, frontMatter, images } = input;
  /** @type {string[]} */
  const lines = [];
  /** @type {ConvertOutput['ranges']} */
  const ranges = [];
  /** @type {Issue[]} */
  const warnings = [];
  /** @type {Issue[]} */
  const errors = [];
  /** @type {Map<string, Origin>} */
  const imageOrigins = new Map();
  const warnedOnce = new Set();

  /** @returns {ElementOrigin} */
  const origin = (/** @type {string} */ element, /** @type {string | null} */ field = null) => ({ kind: 'element', document: documentId, tab: tabId, element, field });
  const issue = (/** @type {Issue[]} */ list, /** @type {string} */ code, /** @type {Origin} */ at, /** @type {string} */ message, /** @type {string | null} */ fix = null) => list.push({ code, message, fix, origin: at });
  const warnOnce = (/** @type {string} */ key, /** @type {Origin} */ at, /** @type {string} */ message, /** @type {string | null} */ fix = null) => {
    if (warnedOnce.has(key)) return;
    warnedOnce.add(key);
    issue(warnings, 'SOURCE_UNSUPPORTED', at, message, fix);
  };

  /** Appends lines mapped to `at`. */
  const emit = (/** @type {string[]} */ block, /** @type {Origin} */ at) => {
    if (block.length === 0) return;
    const from = lines.length + 1;
    lines.push(...block);
    ranges.push({ fromLine: from, toLine: lines.length, origin: at });
  };
  /** A blank separator line before a new block (unmapped). */
  const separate = () => {
    if (lines.length > 0 && lines[lines.length - 1] !== '') lines.push('');
  };

  // ---- front matter (from the reviewed mapping and the document name; a Drive-folder document has no
  // mapping: its page ID and path come from the engine, `id` and `path` are null)
  const mapped = frontMatter.id !== null;
  const meta = origin(mapped ? `page metadata (settings.pages[${frontMatter.mappingIndex}])` : 'document title');
  emit(['---'], meta);
  if (mapped) emit([`id: ${frontMatter.id}`], { ...meta, field: 'id' });
  if (frontMatter.path !== null) emit([`path: ${frontMatter.path}`], { ...meta, field: 'path' });
  emit([`title: ${JSON.stringify(frontMatter.title)}`], { ...meta, field: 'title' });
  if (frontMatter.description !== null) emit([`description: ${JSON.stringify(frontMatter.description)}`], { ...meta, field: 'description' });
  if (frontMatter.lang !== null) emit([`lang: ${frontMatter.lang}`], { ...meta, field: 'lang' });
  emit(['---'], meta);

  // ---- inline content of one paragraph
  /**
   * @param {any} paragraph
   * @param {Origin} at
   * @param {{ heading: boolean }} mode
   * @returns {{ text: string, hr: boolean, empty: boolean }}
   */
  const inline = (paragraph, at, mode) => {
    /** @type {Array<{ kind: 'text', text: string, bold: boolean, italic: boolean, link: string | null } | { kind: 'image', markdown: string }>} */
    const segments = [];
    /** @type {Array<{ segment: { bold: boolean, italic: boolean }, raw: import('./text-marks.js').RawMarks }>} */
    const runs = [];
    let hr = false;
    const elements = Array.isArray(paragraph.elements) ? paragraph.elements : [];
    for (const [i, pe] of elements.entries()) {
      const last = i === elements.length - 1;
      if (pe?.textRun) {
        let content = typeof pe.textRun.content === 'string' ? pe.textRun.content : '';
        if (last && content.endsWith('\n')) content = content.slice(0, -1);
        content = content.replace(/\n/g, SOFT_BREAK);
        if (content === '') continue;
        if (/[\uE000\uE001]/.test(content)) {
          issue(errors, 'SOURCE_UNSUPPORTED', at, 'This paragraph contains a private-use character (U+E000 or U+E001) that cannot be published.', 'Delete the invisible character from the paragraph.');
          continue;
        }
        const style = pe.textRun.textStyle ?? {};
        if (style.strikethrough) warnOnce('strike', at, 'Strikethrough formatting is not carried over; the text is published without it.');
        const link = linkOf(style.link, at);
        const segment = { kind: /** @type {const} */ ('text'), text: content, bold: false, italic: false, link };
        segments.push(segment);
        runs.push({ segment, raw: rawMarks(style, content) });
      } else if (pe?.inlineObjectElement) {
        const id = pe.inlineObjectElement.inlineObjectId;
        const image = typeof id === 'string' ? inlineImage(tab, id) : { ok: /** @type {const} */ (false), why: 'an inline object without an ID' };
        if (!image.ok) {
          issue(errors, 'SOURCE_UNSUPPORTED', at, `This paragraph contains ${image.why}, which cannot be published.`, 'Replace it with an inserted image (Insert → Image), or remove it.');
          continue;
        }
        const resolved = images.get(id);
        if (!resolved) {
          issue(errors, 'SOURCE_INVALID_OUTPUT', at, 'An image of this paragraph was not acquired.', 'Sync again.');
          continue;
        }
        if (!imageOrigins.has(id)) imageOrigins.set(id, at);
        segments.push({ kind: 'image', markdown: `![${escapeText(image.alt)}](${resolved.name})` });
      } else if (pe?.horizontalRule) {
        hr = true;
      } else if (pe?.pageBreak || pe?.columnBreak) {
        warnOnce('break', at, 'Page and column breaks are layout only; they are not carried over.');
      } else if (pe?.autoText) {
        warnOnce('autotext', at, 'Automatic text (such as page numbers) is not carried over.');
      } else {
        const key = Object.keys(pe ?? {}).find((k) => !['startIndex', 'endIndex'].includes(k)) ?? 'unknown';
        const what = CHIPS[key] ?? `"${key}" element`;
        issue(errors, 'SOURCE_UNSUPPORTED', at, `This paragraph contains a ${what}, which is not supported.`, key === 'footnoteReference' ? 'Move the footnote text into the paragraph.' : 'Replace it with plain text or a normal link.');
      }
    }
    const marks = resolveMarks(runs.map((r) => r.raw), inheritedMarks(tab, paragraph));
    runs.forEach((run, i) => Object.assign(run.segment, marks[i]));
    const rendered = renderSegments(segments, mode.heading);
    for (const problem of rendered.problems) issue(errors, 'SOURCE_UNSUPPORTED', at, problem.message, problem.fix);
    const text = rendered.text;
    const empty = text.replace(/\\\n/g, '').trim() === '';
    if (hr && !empty) warnOnce('hr-text', at, 'A horizontal line inside a paragraph with text is not carried over.');
    return { text, hr: hr && empty, empty };
  };

  /**
   * @param {any} link
   * @param {Origin} at
   * @returns {string | null}
   */
  const linkOf = (link, at) => {
    if (!link || typeof link !== 'object') return null;
    if (typeof link.url === 'string' && link.url !== '') {
      let parsed;
      try {
        parsed = new URL(link.url);
      } catch {
        parsed = null;
      }
      if (parsed && SAFE_SCHEMES.has(parsed.protocol) && isTemporaryAccessUrl(link.url)) {
        issue(warnings, 'SOURCE_UNSUPPORTED', at, 'A link points to a temporary Google access URL (for example an image download link); its text is published without the link.', 'Link to a page or a permanent address instead.');
        return null;
      }
      if (parsed && SAFE_SCHEMES.has(parsed.protocol)) return link.url;
      issue(warnings, 'SOURCE_UNSUPPORTED', at, 'A link uses an unsupported scheme; its text is published without the link.', 'Use http, https, mailto or tel links.');
      return null;
    }
    warnOnce('internal-link', at, 'Links to headings, bookmarks or tabs are not supported; their text is published without the link.', 'Link to a page URL instead.');
    return null;
  };

  // ---- body
  const content = Array.isArray(tab?.body?.content) ? tab.body.content : [];
  let h1 = 0;
  /** @type {Origin | null} */
  let secondH1 = null;
  let listToggle = 0;
  /** @type {Array<{ element: any, at: Origin }>} */
  let listRun = [];

  const flushList = () => {
    if (listRun.length === 0) return;
    separate();
    renderList(listRun, listToggle);
    listToggle += 1;
    listRun = [];
  };

  /**
   * @param {Array<{ element: any, at: Origin }>} run
   * @param {number} toggle
   */
  const renderList = (run, toggle) => {
    /** @type {Array<{ col: number, ordered: boolean, listId: string }>} */
    const stack = [];
    let topListId = null;
    for (const { element, at } of run) {
      const paragraph = element.paragraph;
      const bullet = paragraph.bullet;
      const listId = typeof bullet.listId === 'string' ? bullet.listId : '';
      let level = Number.isInteger(bullet.nestingLevel) ? bullet.nestingLevel : 0;
      if (level > stack.length) {
        warnOnce('list-skip', at, 'A list item is indented more than one level below the previous item; it is published one level deeper only.');
        level = stack.length;
      }
      const glyph = tab?.lists?.[listId]?.listProperties?.nestingLevels?.[level]?.glyphType;
      const ordered = typeof glyph === 'string' && glyph !== 'NONE' && glyph !== 'GLYPH_TYPE_UNSPECIFIED';
      if (level === 0 && topListId !== null && topListId !== listId) toggle += 1; // another list: a new Markdown list
      if (level === 0) topListId = listId;
      stack.length = level;
      const parentCol = level === 0 ? 0 : (stack[level - 1]?.col ?? 0);
      const marker = ordered ? (toggle % 2 === 0 ? '1.' : '1)') : level === 0 ? (toggle % 2 === 0 ? '-' : '*') : '-';
      const col = parentCol + marker.length + 1;
      stack.push({ col, ordered, listId });
      const { text, empty } = inline(paragraph, at, { heading: false });
      if (empty) continue;
      const indent = ' '.repeat(parentCol);
      const itemLines = text.split('\n');
      emit([`${indent}${marker} ${itemLines[0]}`, ...itemLines.slice(1).map((l) => `${' '.repeat(col)}${l}`)], at);
    }
  };

  for (const [i, element] of content.entries()) {
    const at = (/** @type {string} */ kind) => origin(`body.content[${i}] ${kind}${Number.isInteger(element?.startIndex) ? ` (index ${element.startIndex})` : ''}`);
    if (element?.paragraph?.bullet) {
      listRun.push({ element, at: at('list item') });
      continue;
    }
    flushList();
    if (element?.sectionBreak) continue;
    if (element?.tableOfContents) {
      warnOnce('toc', at('table of contents'), 'The table of contents is generated by Google Docs and is not carried over.');
      continue;
    }
    if (element?.table) {
      const tableAt = at('table');
      separate();
      convertTable(element.table, i, element.startIndex, tableAt);
      continue;
    }
    if (!element?.paragraph) {
      issue(errors, 'SOURCE_UNSUPPORTED', at('element'), 'This document element is not supported.', 'Remove it or replace it with text.');
      continue;
    }
    const paragraph = element.paragraph;
    if (Array.isArray(paragraph.positionedObjectIds) && paragraph.positionedObjectIds.length > 0) {
      issue(errors, 'SOURCE_UNSUPPORTED', at('paragraph'), 'This paragraph has a floating (positioned) image or drawing, which cannot be published.', 'Set the image to "In line with text", or remove it.');
    }
    const style = paragraph.paragraphStyle?.namedStyleType;
    const level = typeof style === 'string' ? HEADING[style] : undefined;
    if (level !== undefined) {
      const headingAt = at(style === 'TITLE' ? 'title' : `heading ${level}`);
      const { text, empty } = inline(paragraph, headingAt, { heading: true });
      if (empty) continue;
      if (level === 1) {
        h1 += 1;
        if (h1 === 2) secondH1 = headingAt;
      }
      separate();
      emit([`${'#'.repeat(level)} ${text}`], headingAt);
      continue;
    }
    const paragraphAt = at('paragraph');
    if (style === 'SUBTITLE') warnOnce('subtitle', paragraphAt, 'The Subtitle style is published as a normal paragraph.');
    const { text, hr, empty } = inline(paragraph, paragraphAt, { heading: false });
    if (hr) {
      separate();
      emit(['* * *'], paragraphAt);
      continue;
    }
    if (empty) continue;
    separate();
    emit(text.split('\n'), paragraphAt);
  }
  flushList();

  if (h1 === 0) issue(errors, 'SOURCE_UNSUPPORTED', origin('body'), 'The document has no paragraph in the Title or Heading 1 style; a page needs exactly one main heading.', 'Format the page heading with the Title or Heading 1 style.');
  else if (h1 > 1 && secondH1) issue(errors, 'SOURCE_UNSUPPORTED', secondH1, `The document has ${h1} paragraphs in the Title or Heading 1 style; a page needs exactly one main heading.`, 'Use Heading 2 for the other sections.');

  for (const [kind, map] of /** @type {Array<[string, any]>} */ ([['headers', tab?.headers], ['footers', tab?.footers]])) {
    if (map && typeof map === 'object' && Object.keys(map).length > 0) warnOnce(kind, origin(kind), `Page ${kind} are not part of the published page.`);
  }

  return { markdown: `${lines.join('\n')}\n`, ranges, warnings, errors, imageOrigins };

  // ---- the named-field component table
  /**
   * @param {any} table
   * @param {number} index
   * @param {unknown} startIndex
   * @param {Origin} tableAt
   */
  function convertTable(table, index, startIndex, tableAt) {
    const rows = Array.isArray(table.tableRows) ? table.tableRows : [];
    const base = `body.content[${index}] table${Number.isInteger(startIndex) ? ` (index ${startIndex})` : ''}`;
    const rowAt = (/** @type {number} */ r, /** @type {string | null} */ field) => origin(`${base} row ${r + 1}`, field);
    const first = rows[0]?.tableCells ?? [];
    const head = first.length >= 1 ? cellText(first[0], rowAt(0, null)) : null;
    if (!head || head.text.trim().toLowerCase() !== 'component') {
      issue(errors, 'SOURCE_UNSUPPORTED', tableAt, 'Tables are supported only as component tables (first row: "component" | <component name>).', 'Turn the table into a component table or into paragraphs and lists.');
      return;
    }
    let ok = true;
    const fail = (/** @type {Origin} */ at, /** @type {string} */ message, /** @type {string} */ fix) => {
      ok = false;
      issue(errors, 'SOURCE_UNSUPPORTED', at, message, fix);
    };
    for (const [r, row] of rows.entries()) {
      const cells = row?.tableCells ?? [];
      const merged = cells.some((/** @type {any} */ c) => (c?.tableCellStyle?.rowSpan ?? 1) > 1 || (c?.tableCellStyle?.columnSpan ?? 1) > 1);
      if (cells.length !== 2 || merged) fail(rowAt(r, null), `Row ${r + 1} of the component table must have exactly two unmerged cells: field name | value.`, 'Split merged cells and keep two columns.');
    }
    if (!ok) return;
    const nameCell = cellText(first[1], rowAt(0, 'component'));
    const name = nameCell.text.trim().toLowerCase();
    if (!COMPONENT_NAME.test(name) || nameCell.image) {
      fail(rowAt(0, 'component'), 'The first row must name the component in its second cell (for example hero or accordion).', 'Write the component name in the second cell of the first row.');
      return;
    }
    /** @typedef {{ kind: 'leaf', value: string, row: number, implicit: boolean } | { kind: 'map', entries: Map<string, Node>, row: number } | { kind: 'list', items: Map<number, Node>, row: number }} Node */
    /** @type {{ kind: 'map', entries: Map<string, Node>, row: number }} */
    const root = { kind: 'map', entries: new Map(), row: 0 };
    let formatted = false;
    for (let r = 1; r < rows.length; r += 1) {
      const cells = rows[r].tableCells;
      const key = cellText(cells[0], rowAt(r, null));
      const fieldName = key.text.trim();
      const value = cellText(cells[1], rowAt(r, fieldName || null));
      formatted ||= key.formatted || value.formatted;
      if (fieldName === '' && value.text.trim() === '' && !value.image) continue; // an empty row
      const at = rowAt(r, fieldName || null);
      if (fieldName === '') {
        fail(at, `Row ${r + 1} has a value but no field name.`, 'Write the field name in the first cell.');
        continue;
      }
      const segments = fieldName.split('.');
      if (!FIELD_SEGMENT.test(segments[0] ?? '') || !segments.every((s) => FIELD_SEGMENT.test(s) || INDEX_SEGMENT.test(s)) || key.image) {
        fail(at, `"${fieldName}" is not a field name: use names such as title, image.alt or items.2.answer.`, 'Use letters for field names and numbers from 1 for list positions, separated by dots.');
        continue;
      }
      if (fieldName === 'name') {
        fail(at, '"name" is reserved: the component name is given in the first row.', 'Remove this row.');
        continue;
      }
      if (value.image) {
        if (segments[segments.length - 1] === 'src') {
          if (value.text.trim() !== '') fail(at, `The value of "${fieldName}" mixes an image and text.`, 'Keep only the image in this cell.');
          else put(segments, value.image.name, r, false, at);
        } else if (value.text.trim() !== '') {
          fail(at, `The value of "${fieldName}" mixes an image and text.`, 'Keep only the image in this cell; give alt text in the image\'s alt text or a separate "' + fieldName + '.alt" row.');
        } else {
          put([...segments, 'src'], value.image.name, r, false, at);
          put([...segments, 'alt'], value.image.alt, r, true, at);
        }
      } else {
        put(segments, value.text.trim(), r, false, at);
      }
    }
    if (formatted) warnOnce(`component-format-${index}`, tableAt, 'Formatting and links inside component tables are not carried over; component fields are plain text.');
    if (!ok) return;
    /** @type {Array<{ text: string, row: number, field: string | null }>} */
    const yaml = [];
    if (!emitMap(root, '', yaml, '')) return;
    emit(['```component', `name: ${name}`], rowAt(0, 'component'));
    for (const line of yaml) emit([line.text], rowAt(line.row, line.field));
    emit(['```'], rowAt(0, 'component'));

    /**
     * @param {string[]} segments
     * @param {string} value
     * @param {number} row
     * @param {boolean} implicit an alt text taken from the image (an explicit row replaces it)
     * @param {Origin} at
     */
    function put(segments, value, row, implicit, at) {
      /** @type {Node} */
      let node = root;
      for (const [s, segment] of segments.entries()) {
        const isLast = s === segments.length - 1;
        const isIndex = INDEX_SEGMENT.test(segment);
        if (node.kind === 'leaf') {
          fail(at, `"${segments.join('.')}" conflicts with the value of "${segments.slice(0, s).join('.')}".`, 'Remove one of the two rows.');
          return;
        }
        if (isIndex !== (node.kind === 'list')) {
          fail(at, `"${segments.join('.')}" uses "${segments.slice(0, s).join('.')}" both as a list and as a field group.`, 'Use numbers only for list positions.');
          return;
        }
        const container = /** @type {Map<any, Node>} */ (node.kind === 'list' ? node.items : node.entries);
        const k = isIndex ? Number(segment) : segment;
        const existing = container.get(k);
        if (isLast) {
          if (existing && !(existing.kind === 'leaf' && (existing.implicit || implicit))) {
            fail(at, `The field "${segments.join('.')}" is given twice (rows ${existing.row + 1} and ${row + 1}).`, 'Keep one row per field.');
            return;
          }
          if (existing && existing.kind === 'leaf' && implicit) return; // an explicit row already set it
          container.set(k, { kind: 'leaf', value, row, implicit });
          return;
        }
        if (!existing) {
          /** @type {Node} */
          const created = INDEX_SEGMENT.test(segments[s + 1] ?? '') ? { kind: 'list', items: new Map(), row } : { kind: 'map', entries: new Map(), row };
          container.set(k, created);
          node = created;
        } else node = existing;
      }
    }

    /**
     * @param {{ kind: 'map', entries: Map<string, Node>, row: number }} map
     * @param {string} indent
     * @param {Array<{ text: string, row: number, field: string | null }>} out
     * @param {string} prefix field path of this map
     * @returns {boolean}
     */
    function emitMap(map, indent, out, prefix) {
      for (const [key, node] of map.entries) {
        const field = prefix ? `${prefix}.${key}` : key;
        if (node.kind === 'leaf') out.push({ text: `${indent}${key}: ${JSON.stringify(node.value)}`, row: node.row, field });
        else if (node.kind === 'map') {
          out.push({ text: `${indent}${key}:`, row: node.row, field });
          if (!emitMap(node, `${indent}  `, out, field)) return false;
        } else {
          out.push({ text: `${indent}${key}:`, row: node.row, field });
          const positions = [...node.items.keys()].sort((a, b) => a - b);
          for (const [n, position] of positions.entries()) {
            if (position !== n + 1) {
              fail(rowAt(node.row, field), `The list "${field}" has position ${position} but no position ${n + 1}.`, `Number the rows of "${field}" 1, 2, 3 … without gaps.`);
              return false;
            }
            const item = /** @type {Node} */ (node.items.get(position));
            const itemField = `${field}.${position}`;
            if (item.kind === 'leaf') out.push({ text: `${indent}  - ${JSON.stringify(item.value)}`, row: item.row, field: itemField });
            else if (item.kind === 'map') {
              const start = out.length;
              if (!emitMap(item, `${indent}    `, out, itemField)) return false;
              const firstLine = out[start];
              if (firstLine) firstLine.text = `${indent}  - ${firstLine.text.slice(indent.length + 4)}`;
            } else {
              fail(rowAt(item.row, itemField), `"${itemField}" nests a list directly in a list, which is not supported.`, 'Give the list items named fields, for example items.1.title.');
              return false;
            }
          }
        }
      }
      return true;
    }
  }

  /**
   * Plain text of a table cell (paragraphs joined by line breaks) and its
   * single image, if any.
   * @param {any} cell
   * @param {Origin} at
   * @returns {{ text: string, image: { name: string, alt: string } | null, formatted: boolean }}
   */
  function cellText(cell, at) {
    const parts = [];
    /** @type {{ name: string, alt: string } | null} */
    let image = null;
    let formatted = false;
    for (const element of Array.isArray(cell?.content) ? cell.content : []) {
      if (!element?.paragraph) {
        issue(errors, 'SOURCE_UNSUPPORTED', at, 'A component table cell may contain only text or one image (no nested tables).', 'Move the nested content out of the table.');
        continue;
      }
      let text = '';
      for (const pe of element.paragraph.elements ?? []) {
        if (pe?.textRun) {
          const style = pe.textRun.textStyle ?? {};
          if (style.bold || style.italic || style.link || style.strikethrough) formatted = true;
          text += String(pe.textRun.content ?? '').replace(/\n$/, '').replace(/[\n\u000b]/g, '\n');
        } else if (pe?.inlineObjectElement) {
          const id = pe.inlineObjectElement.inlineObjectId;
          const found = typeof id === 'string' ? inlineImage(tab, id) : { ok: /** @type {const} */ (false), why: 'an inline object without an ID' };
          const resolved = typeof id === 'string' ? images.get(id) : undefined;
          if (!found.ok) issue(errors, 'SOURCE_UNSUPPORTED', at, `A component table cell contains ${found.why}, which cannot be published.`, 'Use an inserted image.');
          else if (!resolved) issue(errors, 'SOURCE_INVALID_OUTPUT', at, 'An image of this table cell was not acquired.', 'Sync again.');
          else if (image) issue(errors, 'SOURCE_UNSUPPORTED', at, 'A component table cell may contain at most one image.', 'Keep one image per row.');
          else {
            image = { name: resolved.name, alt: found.alt };
            if (typeof id === 'string' && !imageOrigins.has(id)) imageOrigins.set(id, at);
          }
        } else {
          const key = Object.keys(pe ?? {}).find((k) => !['startIndex', 'endIndex'].includes(k)) ?? 'unknown';
          issue(errors, 'SOURCE_UNSUPPORTED', at, `A component table cell contains a ${CHIPS[key] ?? `"${key}" element`}, which is not supported.`, 'Use plain text.');
        }
      }
      parts.push(text);
    }
    // The lookbehind: a long run of empty lines in the middle is not retried from each line break.
    return { text: parts.join('\n').replace(/^\n+|(?<!\n)\n+$/g, ''), image, formatted };
  }
}

/**
 * Markdown of a paragraph's segments: merged style runs, links grouped,
 * whitespace kept outside emphasis markers, soft breaks as hard breaks (or
 * spaces in headings).
 * @param {Array<{ kind: 'text', text: string, bold: boolean, italic: boolean, link: string | null, code?: boolean } | { kind: 'image', markdown: string }>} segments
 * @param {boolean} heading
 */
export function renderSegments(segments, heading) {
  /** @type {Array<{ message: string, fix: string }>} */
  const problems = [];
  /** @type {typeof segments} */
  const merged = [];
  for (const segment of segments) {
    const previous = merged[merged.length - 1];
    if (segment.kind === 'text' && previous?.kind === 'text' && previous.bold === segment.bold && previous.italic === segment.italic && previous.link === segment.link && (previous.code ?? false) === (segment.code ?? false)) {
      previous.text += segment.text;
    } else merged.push(segment.kind === 'text' ? { ...segment } : segment);
  }
  let out = '';
  for (let i = 0; i < merged.length; ) {
    const segment = /** @type {(typeof merged)[number]} */ (merged[i]);
    if (segment.kind === 'text' && segment.link !== null) {
      const url = segment.link;
      const run = [];
      while (i < merged.length) {
        const s = /** @type {(typeof merged)[number]} */ (merged[i]);
        if (s.kind !== 'text' || s.link !== url) break;
        run.push(s);
        i += 1;
      }
      const inner = styledRun(run);
      const [lead, core, tail] = spaceAround(inner);
      out += core === '' ? inner : `${lead}[${core}](<${linkDestination(url)}>)${tail}`;
      continue;
    }
    if (segment.kind === 'image') {
      out += segment.markdown;
      i += 1;
      continue;
    }
    const run = [];
    for (let s = merged[i]; s?.kind === 'text' && s.link === null; s = merged[++i]) run.push(s);
    out += styledRun(run);
  }
  out = heading ? out.replace(/\u000b/g, ' ') : hardBreaks(out);
  // No leading indentation (it could start a code block) and no trailing spaces (they could make a hard break).
  out = trimmedLines(out).replace(/^(?:\\\n)+|(?:\\\n)+$/g, '');
  problems.push(...checkDelimiters(out));
  return { text: stripMarks(out), problems };
}

// Emphasis delimiters are written as <mark><run>, where <mark> is OPEN_MARK or
// CLOSE_MARK (private-use characters that never occur in escaped text; text
// runs are cleaned of them). checkDelimiters applies CommonMark's
// delimiter-run rules (spec 0.31, "Emphasis and strong emphasis") to the
// final Markdown: an opener must be left-flanking, a closer right-flanking,
// and two delimiter runs must never touch (they would fuse into one run with
// a different meaning). Every literal "*" in text is escaped, so the marked
// runs are the only delimiters. A violation means the formatting cannot be
// written in Markdown: it is reported, never published as literal markers.
const OPEN_MARK = '\uE000';
const CLOSE_MARK = '\uE001';
const MARKS = /[\uE000\uE001]/g;
const stripMarks = (/** @type {string} */ text) => text.replace(MARKS, '');
const isSpace = (/** @type {string | undefined} */ c) => c === undefined || /\s/u.test(c);
const isPunct = (/** @type {string | undefined} */ c) => c !== undefined && /[\p{P}\p{S}]/u.test(c);
const PUNCTUATION_EDGE = {
  message: 'Bold or italic formatting starts or ends at punctuation directly next to a letter or digit (for example a bold "!" right after "Hello"). Markdown cannot express this; it would be published as literal * characters.',
  fix: 'Remove the bold/italic from the punctuation mark, or apply it to the whole word including the punctuation.',
};
const TOUCHING_STYLES = {
  message: 'Two different bold/italic styles meet without a space between them (for example "Hel" in bold followed by "lo" in italic). Markdown cannot express this boundary; it would be published as literal * characters.',
  fix: 'Use one style for the whole word, or put a space between the differently formatted parts.',
};

/** @param {string} text */
function checkDelimiters(text) {
  /** @type {Array<{ message: string, fix: string }>} */
  const found = [];
  const add = (/** @type {{ message: string, fix: string }} */ p) => {
    if (!found.includes(p)) found.push(p);
  };
  for (let i = 0; i < text.length; i += 1) {
    const mark = text[i];
    if (mark !== OPEN_MARK && mark !== CLOSE_MARK) continue;
    let end = i + 1;
    while (text[end] === '*') end += 1;
    const before = text[i - 1];
    const after = text[end];
    // A neighbouring delimiter run: the runs would fuse.
    if (before === '*' || after === OPEN_MARK || after === CLOSE_MARK) {
      add(TOUCHING_STYLES);
      continue;
    }
    const p = before === '\n' ? undefined : before;
    const q = after === '\n' ? undefined : after;
    const left = !isSpace(q) && (!isPunct(q) || isSpace(p) || isPunct(p));
    const right = !isSpace(p) && (!isPunct(p) || isSpace(q) || isPunct(q));
    if (mark === OPEN_MARK ? !left : !right) add(PUNCTUATION_EDGE);
  }
  return found;
}

/**
 * Text segments in a row (the same link or none): each stretch of the same bold/italic is one emphasis, code spans
 * inside it included (`**Метка `sign:1.26`**`, not `**Метка** **`sign:1.26`**`, which reads differently).
 * @param {Array<{ text: string, bold: boolean, italic: boolean, code?: boolean }>} run
 */
function styledRun(run) {
  let out = '';
  for (let i = 0; i < run.length; ) {
    const first = /** @type {(typeof run)[number]} */ (run[i]);
    let raw = '';
    for (let s = run[i]; s && s.bold === first.bold && s.italic === first.italic; s = run[++i]) raw += piece(s.text, s.code ?? false);
    const [lead, core, tail] = spaceAround(raw);
    out += core === '' ? raw : `${lead}${emphasized(core, first.bold, first.italic)}${tail}`;
  }
  return out;
}

/** One piece of a run: escaped text, or a code span with the whitespace around it kept outside. @param {string} text @param {boolean} code */
function piece(text, code) {
  const [lead, core, tail] = spaceAround(text);
  return code && core !== '' ? `${lead}${inlineCode(core)}${tail}` : escapeText(text);
}

/** @param {string} markdown @param {boolean} bold @param {boolean} italic */
function emphasized(markdown, bold, italic) {
  if (!bold && !italic) return markdown;
  const marker = bold && italic ? '***' : bold ? '**' : '*';
  return `${OPEN_MARK}${marker}${markdown}${CLOSE_MARK}${marker}`;
}

/**
 * A CommonMark code span of `text`: a backtick fence longer than any run inside, padded with a space when the
 * text starts or ends with a backtick. Soft breaks become spaces (a code span is one line).
 * @param {string} text
 */
export function inlineCode(text) {
  const flat = text.replace(/[\n\u000b]/g, ' ');
  const longest = Math.max(0, ...[...flat.matchAll(/`+/g)].map((m) => m[0].length));
  const fence = '`'.repeat(longest + 1);
  const pad = flat.startsWith('`') || flat.endsWith('`') ? ' ' : '';
  return `${fence}${pad}${flat}${pad}${fence}`;
}
