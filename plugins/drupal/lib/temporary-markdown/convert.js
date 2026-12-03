// Drupal `basic_html` → Foliwake Markdown (DR-5, DR-9). TEMPORARY: part of the
// isolated conversion behind ../convert-temporary.js (see its header).
//
// Drupal HTML is NOT a new input format: the supported subset is converted
// to CommonMark that the engine's normal content pipeline validates and
// renders; everything else is reported as a problem naming the element (or
// attribute) and the reason, and the page becomes an `error` (no successful
// partial page, nothing silently dropped).
//
// Supported: paragraphs, h2–h4, strong/em, links, ul/ol (nested, ol start),
// blockquote, line breaks, images embedded as <drupal-media> or
// <img data-entity-type="file" data-entity-uuid>. Unsupported: everything
// else (tables, iframes/embeds, inline styles, scripts, classes, other
// headings, captions, remote images, …).
//
// Conversion is two-phase so the caller can fetch embedded media between
// them: collectEmbeds(tree) names what the body embeds; toMarkdown(tree,
// context) renders with the resolved embeds and link targets.

import { attr } from './html.js';

/**
 * @typedef {import('./html.js').HtmlNode} HtmlNode
 * @typedef {import('./html.js').ElementNode} ElementNode
 * @typedef {{ code: string, message: string, line: number, column: number, element: string }} Problem
 * @typedef {{ kind: 'media' | 'file', uuid: string }} EmbedKey
 * @typedef {{ ok: true, name: string, alt: string } | { ok: false, code: string, message: string }} EmbedTarget
 * @typedef {{ ok: true, url: string } | { ok: false, code: string, message: string }} LinkTarget
 * @typedef {{ href: string, entityType: string | null, entityUuid: string | null }} LinkRequest
 * @typedef {{ embed: (key: EmbedKey) => EmbedTarget, link: (request: LinkRequest) => LinkTarget }} ConvertContext
 * @typedef {{ markdown: string, line: number, column: number, element: string }} Block
 * @typedef {{ ok: true, blocks: Block[], summary: string | null, warnings: Problem[] } | { ok: false, problems: Problem[], warnings: Problem[] }} Converted
 */

export const UNSUPPORTED = 'DRUPAL_HTML_UNSUPPORTED';
const HEADINGS = /** @type {Record<string, number>} */ ({ h2: 2, h3: 3, h4: 4 });
const INLINE = new Set(['strong', 'em', 'a', 'br', 'img']);
const BLOCK = new Set(['p', 'h2', 'h3', 'h4', 'ul', 'ol', 'blockquote', 'drupal-media']);

/** Why an element is not supported (reason text for the diagnostic). */
const REASONS = /** @type {Record<string, string>} */ ({
  h1: 'the page title is the only level-1 heading; use Heading 2–4 in the body',
  h5: 'only Heading 2–4 are supported in the body',
  h6: 'only Heading 2–4 are supported in the body',
  table: 'tables have no Foliwake Markdown form',
  iframe: 'embedded frames are not published',
  script: 'scripts are never published',
  style: 'styles are never published',
  hr: 'horizontal lines are not part of the supported subset',
  code: 'inline code is not part of the supported subset',
  pre: 'preformatted blocks are not part of the supported subset',
  b: 'use Bold (strong) instead',
  i: 'use Italic (em) instead',
  u: 'underline has no Foliwake Markdown form',
  s: 'strikethrough has no Foliwake Markdown form',
  sub: 'subscript has no Foliwake Markdown form',
  sup: 'superscript has no Foliwake Markdown form',
  span: 'inline styling has no Foliwake Markdown form',
  div: 'layout containers have no Foliwake Markdown form',
  figure: 'figures and captions are not part of the supported subset',
  cite: 'citations are not part of the supported subset',
  dl: 'definition lists are not part of the supported subset',
  'drupal-entity': 'only media embeds (<drupal-media>) are supported',
});

const ASCII_WS = /[ \t\n\r\f]+/g;
const PUNCT = /[\p{P}\p{S}]/u;
const UWS = /[\s ]/u;

const describe = (/** @type {ElementNode} */ el) => `<${el.name}>`;

/**
 * The embedded media of a body, in document order (each key once).
 * @param {HtmlNode[]} nodes
 * @returns {EmbedKey[]}
 */
export function collectEmbeds(nodes) {
  /** @type {EmbedKey[]} */
  const out = [];
  const seen = new Set();
  const walk = (/** @type {HtmlNode[]} */ list) => {
    for (const node of list) {
      if (node.type !== 'element') continue;
      /** @type {EmbedKey | null} */
      let key = null;
      if (node.name === 'drupal-media' && attr(node, 'data-entity-type') === 'media') key = { kind: 'media', uuid: attr(node, 'data-entity-uuid') ?? '' };
      if (node.name === 'img' && attr(node, 'data-entity-type') === 'file') key = { kind: 'file', uuid: attr(node, 'data-entity-uuid') ?? '' };
      if (key && isUuid(key.uuid) && !seen.has(`${key.kind}:${key.uuid}`)) {
        seen.add(`${key.kind}:${key.uuid}`);
        out.push(key);
      }
      walk(node.children);
    }
  };
  walk(nodes);
  return out;
}

/**
 * The inline Markdown of one block, kept as appended pieces and read or cut only near its end.
 * One growing string would not do: reading its last character after an append copies the whole
 * concatenated string (V8 flattens it), at every text and `<br>` — quadratic in a body of many line breaks.
 */
class InlineBuffer {
  /** @type {string[]} */
  #pieces = [];
  length = 0;

  /** @param {string} text */
  append(text) {
    if (text === '') return;
    this.#pieces.push(text);
    this.length += text.length;
  }

  /**
   * The character at `index`, or '' outside the text. Walks back from the end.
   * @param {number} index
   */
  charAt(index) {
    if (index < 0 || index >= this.length) return '';
    let end = this.length;
    for (let k = this.#pieces.length - 1; k >= 0; k -= 1) {
      const piece = /** @type {string} */ (this.#pieces[k]);
      const start = end - piece.length;
      if (index >= start) return /** @type {string} */ (piece[index - start]);
      end = start;
    }
    return '';
  }

  /** @param {string} char */
  endsWith(char) {
    return this.charAt(this.length - 1) === char;
  }

  /** True when the text is empty or ends with a line break. */
  atLineStart() {
    return this.length === 0 || this.endsWith('\n');
  }

  /**
   * Removes the text from `index` on and returns it.
   * @param {number} index
   */
  cut(index) {
    /** @type {string[]} */
    const removed = [];
    while (this.length > index) {
      const piece = /** @type {string} */ (this.#pieces.pop());
      const start = this.length - piece.length;
      if (start >= index) {
        removed.push(piece);
        this.length = start;
        continue;
      }
      this.#pieces.push(piece.slice(0, index - start));
      removed.push(piece.slice(index - start));
      this.length = index;
    }
    return removed.reverse().join('');
  }

  /** Removes the spaces at the end; true when there were any. */
  trimSpaces() {
    let trimmed = false;
    while (this.endsWith(' ')) {
      this.cut(this.length - 1);
      trimmed = true;
    }
    return trimmed;
  }

  toString() {
    return this.#pieces.join('');
  }
}

/** @param {string} value */
export const isUuid = (value) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value);

/**
 * Converts a parsed body to Markdown blocks.
 * @param {HtmlNode[]} nodes
 * @param {ConvertContext} context
 * @returns {Converted}
 */
export function toMarkdown(nodes, context) {
  /** @type {Problem[]} */
  const problems = [];
  /** @type {Problem[]} */
  const warnings = [];
  const problem = (/** @type {{ line: number, column: number }} */ at, /** @type {string} */ element, /** @type {string} */ message, code = UNSUPPORTED) => problems.push({ code, message, line: at.line, column: at.column, element });
  const warn = (/** @type {{ line: number, column: number }} */ at, /** @type {string} */ element, /** @type {string} */ message, code = 'DRUPAL_HTML_DROPPED') => warnings.push({ code, message, line: at.line, column: at.column, element });

  // ---- attributes: every attribute is either used, dropped with a warning (not content), or a problem.
  /** @type {Record<string, { use?: string[], drop?: string[], need?: Record<string, string> }>} */
  const ATTRS = {
    p: {},
    h2: {},
    h3: {},
    h4: {},
    strong: {},
    em: {},
    br: {},
    ul: {},
    ol: { use: ['start'] },
    li: {},
    blockquote: {},
    a: { use: ['href', 'title', 'data-entity-type', 'data-entity-uuid'], drop: ['hreflang', 'data-entity-substitution', 'target', 'rel'] },
    img: { use: ['alt', 'data-entity-type', 'data-entity-uuid'], drop: ['src', 'width', 'height', 'loading', 'data-align'], need: { 'data-entity-type': 'file' } },
    'drupal-media': { use: ['alt', 'data-entity-type', 'data-entity-uuid'], drop: ['data-view-mode', 'data-align'], need: { 'data-entity-type': 'media' } },
  };
  const checkAttributes = (/** @type {ElementNode} */ el) => {
    const rule = ATTRS[el.name] ?? {};
    let fine = true;
    for (const [name] of el.attrs) {
      if (rule.use?.includes(name)) continue;
      if (rule.drop?.includes(name)) {
        warn(el, describe(el), `the ${name} attribute of ${describe(el)} has no Foliwake form and is not published`);
        continue;
      }
      const why =
        name === 'style' ? 'inline styles are not published'
        : name === 'class' ? 'classes are not published'
        : name.startsWith('on') ? 'event handlers are never published'
        : name === 'data-caption' ? 'captions are not part of the supported subset'
        : name === 'id' ? 'anchors (id) are not part of the supported subset'
        : 'the attribute is not part of the supported subset';
      problem(el, describe(el), `${describe(el)} has the attribute ${name}: ${why}`);
      fine = false;
    }
    for (const [name, value] of Object.entries(rule.need ?? {})) {
      if (attr(el, name) !== value) {
        problem(el, describe(el), el.name === 'img' ? '<img> without data-entity-type="file" and data-entity-uuid: only images uploaded to Drupal are supported (remote images are not)' : `${describe(el)} must have ${name}="${value}"`);
        fine = false;
      }
    }
    return fine;
  };

  // ---- inline rendering into a buffer, with emphasis flanking checks.
  /** @typedef {{ open: number, close: number, marker: string, el: ElementNode }} Run */
  // `lastClosed`: per marker, the run whose closing delimiter was written last. Only it can end exactly at
  // the end of the text, so continuing a run needs no search through every run of the block.
  /** @typedef {{ s: InlineBuffer, runs: Run[], lastClosed: Map<string, Run> }} Out */

  const escapeText = escapeInline;

  /**
   * @param {HtmlNode[]} children
   * @param {Out} out
   * @param {{ inLink: boolean, inHeading: boolean, active: string[] }} state
   */
  const inline = (children, out, state) => {
    for (const node of children) {
      if (node.type === 'text') {
        let text = node.value.replace(ASCII_WS, ' ');
        if (out.s.atLineStart() || out.s.endsWith(' ')) text = text.replace(/^ +/, '');
        if (text === '') continue;
        const escaped = escapeText(text);
        out.s.append(out.s.atLineStart() ? escapeLineStart(escaped) : escaped);
        continue;
      }
      const el = node;
      if (!INLINE.has(el.name)) {
        if (BLOCK.has(el.name)) problem(el, describe(el), `${describe(el)} cannot appear inside text (line ${el.line}); the HTML nesting is not supported`, 'DRUPAL_HTML_MALFORMED');
        else problem(el, describe(el), `${describe(el)} is not supported: ${REASONS[el.name] ?? 'it is not part of the supported subset'}`);
        continue;
      }
      if (!checkAttributes(el)) continue;
      switch (el.name) {
        case 'br':
          if (state.inHeading) {
            problem(el, '<br>', 'a line break inside a heading has no Foliwake Markdown form');
            break;
          }
          out.s.trimSpaces();
          if (!out.s.atLineStart()) out.s.append('\\\n');
          break;
        case 'strong':
        case 'em': {
          const marker = el.name === 'strong' ? '**' : '*';
          if (!hasContent(el)) {
            warn(el, describe(el), `an empty ${describe(el)} was skipped`);
            break;
          }
          // Bold inside bold (italic inside italic) adds nothing: its text continues the outer run.
          if (state.active.includes(el.name)) {
            inline(el.children, out, state);
            break;
          }
          const inside = { ...state, active: [...state.active, el.name] };
          // A run of the same kind that ends exactly here (<strong>a</strong><strong>b</strong>) is
          // continued instead of opening a new one: "**a****b**" would be ONE strong with literal "a****b".
          const last = out.lastClosed.get(marker);
          const previous = last && last.close + marker.length === out.s.length ? last : undefined;
          if (previous) {
            out.s.cut(previous.close);
            inline(el.children, out, inside);
            const trailing = out.s.trimSpaces() ? ' ' : '';
            previous.close = out.s.length;
            out.s.append(marker + trailing);
            break;
          }
          const open = out.s.length;
          out.s.append(marker);
          const inner = out.s.length;
          const firstInside = out.runs.length;
          inline(el.children, out, inside);
          if (out.s.length === inner) {
            out.s.cut(open);
            break;
          }
          // Spaces at the edges move outside the delimiters (CommonMark flanking).
          const moved = moveLeadingSpace(out, open, inner, firstInside);
          const trailing = out.s.trimSpaces() ? ' ' : '';
          const close = out.s.length;
          out.s.append(marker + trailing);
          const run = { open: open + moved, close, marker, el };
          out.runs.push(run);
          out.lastClosed.set(marker, run);
          break;
        }
        case 'a': {
          if (state.inLink) {
            problem(el, '<a>', 'a link inside a link is not supported', 'DRUPAL_HTML_MALFORMED');
            break;
          }
          const href = attr(el, 'href');
          if (href === null || href.trim() === '') {
            problem(el, '<a>', 'a link without an address (href) is not supported');
            break;
          }
          const target = context.link({ href: href.trim(), entityType: attr(el, 'data-entity-type'), entityUuid: attr(el, 'data-entity-uuid') });
          if (!target.ok) {
            problem(el, '<a>', target.message, target.code);
            break;
          }
          if (!hasContent(el)) {
            warn(el, '<a>', 'a link without text was skipped (nothing visible to click)');
            break;
          }
          const open = out.s.length;
          out.s.append('[');
          const inner = out.s.length;
          const firstInside = out.runs.length;
          inline(el.children, out, { ...state, inLink: true });
          moveLeadingSpace(out, open, inner, firstInside);
          const trailing = out.s.trimSpaces() ? ' ' : '';
          const title = attr(el, 'title');
          out.s.append(`](${destination(target.url)}${title && title.trim() ? ` "${title.trim().replace(ASCII_WS, ' ').replace(/[\\"]/g, (c) => `\\${c}`)}"` : ''})${trailing}`);
          break;
        }
        case 'img': {
          const embedded = embedImage(el, { kind: 'file', uuid: attr(el, 'data-entity-uuid') ?? '' }, attr(el, 'alt'));
          if (embedded !== null) out.s.append(embedded);
          break;
        }
      }
    }
  };

  /**
   * A space right after an opening delimiter (at `inner`) moves before it (at
   * `open`), unless a space or a line start is already there. Returns how far
   * the delimiter moved (0 or 1). Runs from `firstInside` on are the ones recorded inside the element:
   * only they can lie after `inner`.
   */
  const moveLeadingSpace = (/** @type {Out} */ out, /** @type {number} */ open, /** @type {number} */ inner, /** @type {number} */ firstInside) => {
    if (out.s.charAt(inner) !== ' ') return 0;
    const rest = out.s.cut(inner + 1);
    const delimiter = out.s.cut(open).slice(0, inner - open);
    if (out.s.atLineStart() || out.s.endsWith(' ')) {
      out.s.append(delimiter + rest);
      // One character less after `inner`: runs recorded inside move back.
      for (const run of out.runs.slice(firstInside)) {
        if (run.open > inner) run.open -= 1;
        if (run.close > inner) run.close -= 1;
      }
      return 0;
    }
    out.s.append(` ${delimiter}${rest}`);
    return 1;
  };

  /** `![alt](name)` for an embedded image, or null after reporting a problem. */
  const embedImage = (/** @type {ElementNode} */ el, /** @type {EmbedKey} */ key, /** @type {string | null} */ altOverride) => {
    if (!isUuid(key.uuid)) {
      problem(el, describe(el), `${describe(el)} has no valid data-entity-uuid`);
      return null;
    }
    const target = context.embed(key);
    if (!target.ok) {
      problem(el, describe(el), target.message, target.code);
      return null;
    }
    const alt = (altOverride ?? target.alt).replace(ASCII_WS, ' ').trim();
    return `![${escapeText(alt)}](${destination(target.name)})`;
  };

  /** True when an element has visible content (text other than ASCII whitespace, or an image). */
  const hasContent = (/** @type {ElementNode} */ el) => {
    /** @type {(nodes: HtmlNode[]) => boolean} */
    const any = (nodes) => nodes.some((n) => (n.type === 'text' ? n.value.replace(ASCII_WS, '') !== '' : n.name === 'img' || n.name === 'drupal-media' || any(n.children)));
    return any(el.children);
  };

  /**
   * Inline content rendered as one block's text (whitespace trimmed, flanking checked).
   * @param {HtmlNode[]} children
   * @param {{ inHeading: boolean }} options
   */
  const inlineText = (children, { inHeading }) => {
    /** @type {Out} */
    const out = { s: new InlineBuffer(), runs: [], lastClosed: new Map() };
    inline(children, out, { inLink: false, inHeading, active: [] });
    out.s.trimSpaces();
    const text = out.s.toString().replace(/\\\n$/, '');
    // Delimiters that touch form one delimiter run in CommonMark. Safe: a closer directly followed by an
    // opener of the OTHER kind ("*a***b**"), and nested openers/closers of different kinds ("***x***").
    // Anything else (e.g. "**a*****b***") could re-pair the delimiters: refused, never guessed.
    /** @type {Array<{ at: number, length: number, kind: 'open' | 'close', marker: string, el: ElementNode }>} */
    const tokens = out.runs.flatMap((r) => [
      { at: r.open, length: r.marker.length, kind: /** @type {const} */ ('open'), marker: r.marker, el: r.el },
      { at: r.close, length: r.marker.length, kind: /** @type {const} */ ('close'), marker: r.marker, el: r.el },
    ]).sort((a, b) => a.at - b.at);
    for (let k = 0; k < tokens.length; ) {
      const group = [/** @type {(typeof tokens)[number]} */ (tokens[k])];
      while (k + group.length < tokens.length) {
        const last = /** @type {(typeof tokens)[number]} */ (group[group.length - 1]);
        const next = /** @type {(typeof tokens)[number]} */ (tokens[k + group.length]);
        if (next.at !== last.at + last.length) break;
        group.push(next);
      }
      k += group.length;
      if (group.length === 1) continue;
      const kinds = group.map((t) => t.kind).join(',');
      const markers = new Set(group.map((t) => t.marker));
      const safe = group.length === 2 && markers.size === 2 && (kinds === 'close,open' || kinds === 'open,open' || kinds === 'close,close');
      if (!safe) {
        const el = /** @type {(typeof tokens)[number]} */ (group[0]).el;
        problem(el, describe(el), `${describe(el)} touches other bold/italic markup in a way Markdown emphasis cannot express unambiguously; add a space or simplify the formatting`);
      }
    }
    for (const run of out.runs) {
      const before = run.open === 0 ? '' : text[run.open - 1] ?? '';
      const first = text[run.open + run.marker.length] ?? '';
      const last = text[run.close - 1] ?? '';
      const after = text[run.close + run.marker.length] ?? '';
      const leftOk = first !== '' && !UWS.test(first) && (!PUNCT.test(first) || before === '' || before === '\n' || UWS.test(before) || PUNCT.test(before));
      const rightOk = last !== '' && !UWS.test(last) && (!PUNCT.test(last) || after === '' || after === '\n' || UWS.test(after) || PUNCT.test(after));
      if (!leftOk || !rightOk) {
        problem(run.el, describe(run.el), `${describe(run.el)} starts or ends next to punctuation that is directly attached to a letter, so it cannot be written as Markdown emphasis; add a space or move the punctuation inside or outside the ${run.el.name === 'strong' ? 'bold' : 'italic'} text`);
      }
    }
    return text;
  };

  // ---- blocks
  /**
   * @param {HtmlNode[]} children
   * @param {ElementNode | null} container
   * @returns {Block[]}
   */
  const blocks = (children, container) => {
    /** @type {Block[]} */
    const out = [];
    /** @type {HtmlNode[]} */
    let run = [];
    let previousList = '';
    const flush = () => {
      if (run.length === 0) return;
      const nodes = run;
      run = [];
      if (!nodes.some((n) => (n.type === 'text' ? n.value.replace(ASCII_WS, '') !== '' : true))) return;
      const first = /** @type {HtmlNode} */ (nodes[0]);
      const text = inlineText(nodes, { inHeading: false });
      if (text !== '') out.push({ markdown: text, line: first.line, column: first.column, element: container ? `text in ${describe(container)}` : 'text' });
      previousList = '';
    };
    for (const node of children) {
      if (node.type === 'text' || INLINE.has(node.name)) {
        run.push(node);
        continue;
      }
      flush();
      const el = node;
      if (!BLOCK.has(el.name)) {
        problem(el, describe(el), `${describe(el)} is not supported: ${REASONS[el.name] ?? 'it is not part of the supported subset'}`);
        continue;
      }
      if (!checkAttributes(el)) continue;
      switch (el.name) {
        case 'p': {
          if (!hasContent(el)) {
            warn(el, '<p>', 'an empty paragraph was skipped');
            break;
          }
          const text = inlineText(el.children, { inHeading: false });
          if (text !== '') out.push({ markdown: text, line: el.line, column: el.column, element: '<p>' });
          previousList = '';
          break;
        }
        case 'h2':
        case 'h3':
        case 'h4': {
          if (!hasContent(el)) {
            warn(el, describe(el), `an empty ${describe(el)} was skipped`);
            break;
          }
          const text = inlineText(el.children, { inHeading: true });
          out.push({ markdown: `${'#'.repeat(HEADINGS[el.name] ?? 2)} ${text}`, line: el.line, column: el.column, element: describe(el) });
          previousList = '';
          break;
        }
        case 'ul':
        case 'ol': {
          // Two lists in a row would merge in Markdown: alternate the marker character.
          const kind = el.name;
          const alternate = previousList === kind;
          const list = renderList(el, alternate);
          if (list !== null) out.push({ markdown: list, line: el.line, column: el.column, element: describe(el) });
          previousList = alternate ? '' : kind;
          break;
        }
        case 'blockquote': {
          const inner = blocks(el.children, el);
          if (inner.length === 0) {
            warn(el, '<blockquote>', 'an empty quotation was skipped');
            break;
          }
          const text = inner.map((b) => b.markdown).join('\n\n');
          out.push({ markdown: text.split('\n').map((l) => (l === '' ? '>' : `> ${l}`)).join('\n'), line: el.line, column: el.column, element: '<blockquote>' });
          previousList = '';
          break;
        }
        case 'drupal-media': {
          if (el.children.some((n) => n.type === 'element' || n.value.replace(ASCII_WS, '') !== '')) {
            problem(el, '<drupal-media>', '<drupal-media> must be empty');
            break;
          }
          const image = embedImage(el, { kind: 'media', uuid: attr(el, 'data-entity-uuid') ?? '' }, attr(el, 'alt'));
          if (image !== null) out.push({ markdown: image, line: el.line, column: el.column, element: '<drupal-media>' });
          previousList = '';
          break;
        }
      }
    }
    flush();
    return out;
  };

  /**
   * A list as Markdown (null after a reported problem).
   * @param {ElementNode} el
   * @param {boolean} alternate use '*' / ')' instead of '-' / '.'
   */
  const renderList = (el, alternate) => {
    const ordered = el.name === 'ol';
    let number = 1;
    if (ordered) {
      const start = attr(el, 'start');
      if (start !== null) {
        if (!/^\d{1,9}$/.test(start)) {
          problem(el, '<ol>', `the start attribute of <ol> must be a number from 0 to 999999999, not "${start}"`);
          return null;
        }
        number = Number(start);
      }
    }
    /** @type {string[][]} */
    const items = [];
    let loose = false;
    for (const child of el.children) {
      if (child.type === 'text') {
        if (child.value.replace(ASCII_WS, '') !== '') problem(child, describe(el), `text directly inside ${describe(el)} (outside a list item) is not supported`, 'DRUPAL_HTML_MALFORMED');
        continue;
      }
      if (child.name !== 'li') {
        problem(child, describe(child), `${describe(child)} directly inside ${describe(el)} is not supported (only list items)`, 'DRUPAL_HTML_MALFORMED');
        continue;
      }
      if (!checkAttributes(child)) continue;
      if (child.children.some((n) => n.type === 'element' && (n.name === 'p' || n.name === 'blockquote' || n.name === 'drupal-media'))) loose = true;
      const inner = blocks(child.children, child);
      items.push(inner.map((b) => b.markdown));
    }
    if (items.length === 0) {
      warn(el, describe(el), `an empty ${describe(el)} was skipped`);
      return null;
    }
    const lines = [];
    for (const [i, item] of items.entries()) {
      const marker = ordered ? `${number + i}${alternate ? ')' : '.'} ` : `${alternate ? '*' : '-'} `;
      const pad = ' '.repeat(marker.length);
      const body = item.join(loose ? '\n\n' : '\n');
      const text = body === '' ? marker.trimEnd() : body.split('\n').map((l, k) => (k === 0 ? marker + l : l === '' ? '' : pad + l)).join('\n');
      lines.push(text);
    }
    return lines.join(loose ? '\n\n' : '\n');
  };

  const result = blocks(nodes, null);
  if (problems.length) return { ok: false, problems, warnings };
  return { ok: true, blocks: result, summary: summaryOf(nodes), warnings };
}

/**
 * Escapes plain text for Markdown inline content: character references,
 * emphasis, code spans, links and images, raw HTML/autolinks and heading
 * markers are neutralized with backslashes (CommonMark has no tables or
 * strikethrough; `!` cannot start an image once `[` is escaped).
 * @param {string} text
 */
export function escapeInline(text) {
  return text.replace(/[\\`*_[\]<&#]/g, (c) => `\\${c}`);
}

/**
 * Escapes (already inline-escaped) text that starts a line so that it cannot
 * open a block: an ordered-list number, a bullet, a setext underline, a
 * quotation or a tilde fence.
 * @param {string} text
 */
export function escapeLineStart(text) {
  const ordered = /^(\d{1,9})([.)])/.exec(text);
  if (ordered) return `${ordered[1]}\\${ordered[2]}${text.slice(ordered[0].length)}`;
  if (/^[-+=>~]/.test(text)) return `\\${text}`;
  return text;
}

/**
 * A link destination in angle brackets (spaces allowed; <, > and \ percent-encoded).
 * @param {string} url
 */
export function destination(url) {
  return `<${url.replace(/[<>\\\n\r]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`)}>`;
}

/**
 * Plain text of the first paragraph with text, at most 200 characters (cut at a word, "…").
 * @param {HtmlNode[]} nodes
 * @returns {string | null}
 */
export function summaryOf(nodes) {
  /** @type {(list: HtmlNode[]) => string} */
  const text = (list) => list.map((n) => (n.type === 'text' ? n.value : n.name === 'br' ? ' ' : text(n.children))).join('');
  for (const node of nodes) {
    if (node.type !== 'element' || node.name !== 'p') continue;
    const plain = text(node.children).replace(/[\s]+/gu, ' ').trim();
    if (plain === '') continue;
    if (plain.length <= 200) return plain;
    const cut = plain.slice(0, 200);
    const space = cut.lastIndexOf(' ');
    return `${(space > 120 ? cut.slice(0, space) : cut).replace(/[\s,;:.–—-]+$/u, '')}…`;
  }
  return null;
}
