// TEMPORARY: part of the isolated conversion behind ../convert-temporary.ts.
// Inline content (text, bold, italic, links, line breaks, embedded images) rendered into an
// InlineBuffer, with every emphasis run recorded so inline-text.ts can check its CommonMark flanking.
import type { EmbedKey } from './convert-types.js';
import { checkAttributes } from './attributes.js';
import { ASCII_WS, BLOCK, INLINE, reasonOf } from './elements.js';
import { isUuid } from './embeds.js';
import { destination, escapeInline, escapeLineStart } from './escape.js';
import { attr, type ElementNode, type HtmlNode, type TextNode } from './html.js';
import type { InlineBuffer } from './inline-buffer.js';
import { describe, problem, warn, type Conversion } from './report.js';

/** One bold or italic run: the offsets of its opening and closing delimiters. */
export type Run = { open: number; close: number; marker: string; el: ElementNode };

/**
 * A block's inline output. `lastClosed`: per marker, the run whose closing delimiter was written last.
 * Only it can end exactly at the end of the text, so continuing a run needs no search through every run.
 */
export type Out = { s: InlineBuffer; runs: Run[]; lastClosed: Map<string, Run> };

export type InlineState = { inLink: boolean; inHeading: boolean; active: string[] };

/** True when an element has visible content (text other than ASCII whitespace, or an image). */
export function hasContent(el: ElementNode): boolean {
  const any = (nodes: HtmlNode[]): boolean =>
    nodes.some((n) =>
      n.type === 'text'
        ? n.value.replace(ASCII_WS, '') !== ''
        : n.name === 'img' || n.name === 'drupal-media' || any(n.children),
    );
  return any(el.children);
}

/** `![alt](name)` for an embedded image, or null after reporting a problem. */
export function embedImage(c: Conversion, el: ElementNode, key: EmbedKey, altOverride: string | null): string | null {
  if (!isUuid(key.uuid)) {
    problem(c, el, describe(el), `${describe(el)} has no valid data-entity-uuid`);
    return null;
  }
  const target = c.context.embed(key);
  if (!target.ok) {
    problem(c, el, describe(el), target.message, target.code);
    return null;
  }
  const alt = (altOverride ?? target.alt).replace(ASCII_WS, ' ').trim();
  return `![${escapeInline(alt)}](${destination(target.name)})`;
}

/**
 * A space right after an opening delimiter (at `inner`) moves before it (at
 * `open`), unless a space or a line start is already there. Returns how far
 * the delimiter moved (0 or 1). Runs from `firstInside` on are the ones recorded inside the element:
 * only they can lie after `inner`.
 */
function moveLeadingSpace(out: Out, open: number, inner: number, firstInside: number): number {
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
}

/** A text node: ASCII whitespace collapsed, escaped (also at a line start). */
function renderText(node: TextNode, out: Out): void {
  let text = node.value.replace(ASCII_WS, ' ');
  if (out.s.atLineStart() || out.s.endsWith(' ')) text = text.replace(/^ +/, '');
  if (text === '') return;
  const escaped = escapeInline(text);
  out.s.append(out.s.atLineStart() ? escapeLineStart(escaped) : escaped);
}

/** `<br>`: a hard line break (backslash), never at a line start; refused in a heading. */
function renderBreak(c: Conversion, el: ElementNode, out: Out, state: InlineState): void {
  if (state.inHeading) {
    problem(c, el, '<br>', 'a line break inside a heading has no Foliwake Markdown form');
    return;
  }
  out.s.trimSpaces();
  if (!out.s.atLineStart()) out.s.append('\\\n');
}

/**
 * A run of the same kind that ends exactly here (<strong>a</strong><strong>b</strong>) is
 * continued instead of opening a new one: "**a****b**" would be ONE strong with literal "a****b".
 */
function continueRun(c: Conversion, el: ElementNode, out: Out, inside: InlineState, previous: Run): void {
  out.s.cut(previous.close);
  inline(c, el.children, out, inside);
  const trailing = out.s.trimSpaces() ? ' ' : '';
  previous.close = out.s.length;
  out.s.append(previous.marker + trailing);
}

/** A new run: spaces at the edges move outside the delimiters (CommonMark flanking); empty runs vanish. */
function openRun(c: Conversion, el: ElementNode, out: Out, inside: InlineState, marker: string): void {
  const open = out.s.length;
  out.s.append(marker);
  const inner = out.s.length;
  const firstInside = out.runs.length;
  inline(c, el.children, out, inside);
  if (out.s.length === inner) {
    out.s.cut(open);
    return;
  }
  const moved = moveLeadingSpace(out, open, inner, firstInside);
  const trailing = out.s.trimSpaces() ? ' ' : '';
  const close = out.s.length;
  out.s.append(marker + trailing);
  const run = { open: open + moved, close, marker, el };
  out.runs.push(run);
  out.lastClosed.set(marker, run);
}

/** `<strong>` / `<em>` as `**` / `*` delimiters. */
function renderEmphasis(c: Conversion, el: ElementNode, out: Out, state: InlineState): void {
  const marker = el.name === 'strong' ? '**' : '*';
  if (!hasContent(el)) {
    warn(c, el, describe(el), `an empty ${describe(el)} was skipped`);
    return;
  }
  // Bold inside bold (italic inside italic) adds nothing: its text continues the outer run.
  if (state.active.includes(el.name)) {
    inline(c, el.children, out, state);
    return;
  }
  const inside = { ...state, active: [...state.active, el.name] };
  const last = out.lastClosed.get(marker);
  const previous = last && last.close + marker.length === out.s.length ? last : undefined;
  if (previous) continueRun(c, el, out, inside, previous);
  else openRun(c, el, out, inside, marker);
}

/** ` "title"` of a link, or '' without a title. */
function linkTitle(title: string | null): string {
  if (!title || !title.trim()) return '';
  const escaped = title
    .trim()
    .replace(ASCII_WS, ' ')
    .replace(/[\\"]/g, (ch) => `\\${ch}`);
  return ` "${escaped}"`;
}

/** `<a href>` as `[text](<url> "title")`, with the address the caller resolved. */
function renderLink(c: Conversion, el: ElementNode, out: Out, state: InlineState): void {
  if (state.inLink) {
    problem(c, el, '<a>', 'a link inside a link is not supported', 'DRUPAL_HTML_MALFORMED');
    return;
  }
  const href = attr(el, 'href');
  if (href === null || href.trim() === '') {
    problem(c, el, '<a>', 'a link without an address (href) is not supported');
    return;
  }
  const request = {
    href: href.trim(),
    entityType: attr(el, 'data-entity-type'),
    entityUuid: attr(el, 'data-entity-uuid'),
  };
  const target = c.context.link(request);
  if (!target.ok) {
    problem(c, el, '<a>', target.message, target.code);
    return;
  }
  if (!hasContent(el)) {
    warn(c, el, '<a>', 'a link without text was skipped (nothing visible to click)');
    return;
  }
  const open = out.s.length;
  out.s.append('[');
  const inner = out.s.length;
  const firstInside = out.runs.length;
  inline(c, el.children, out, { ...state, inLink: true });
  moveLeadingSpace(out, open, inner, firstInside);
  const trailing = out.s.trimSpaces() ? ' ' : '';
  const title = attr(el, 'title');
  out.s.append(`](${destination(target.url)}${linkTitle(title)})${trailing}`);
}

/** An element that cannot appear inline: a block element (misnested) or one outside the subset. */
function refuseInline(c: Conversion, el: ElementNode): void {
  if (BLOCK.has(el.name)) {
    const message = `${describe(el)} cannot appear inside text (line ${el.line}); the HTML nesting is not supported`;
    problem(c, el, describe(el), message, 'DRUPAL_HTML_MALFORMED');
  } else {
    problem(c, el, describe(el), `${describe(el)} is not supported: ${reasonOf(el.name)}`);
  }
}

/** One supported inline element whose attributes passed. */
function renderElement(c: Conversion, el: ElementNode, out: Out, state: InlineState): void {
  switch (el.name) {
    case 'br':
      renderBreak(c, el, out, state);
      break;
    case 'strong':
    case 'em':
      renderEmphasis(c, el, out, state);
      break;
    case 'a':
      renderLink(c, el, out, state);
      break;
    case 'img': {
      const embedded = embedImage(c, el, { kind: 'file', uuid: attr(el, 'data-entity-uuid') ?? '' }, attr(el, 'alt'));
      if (embedded !== null) out.s.append(embedded);
      break;
    }
  }
}

/** Renders inline `children` into `out`. */
export function inline(c: Conversion, children: HtmlNode[], out: Out, state: InlineState): void {
  for (const node of children) {
    if (node.type === 'text') {
      renderText(node, out);
      continue;
    }
    if (!INLINE.has(node.name)) {
      refuseInline(c, node);
      continue;
    }
    if (!checkAttributes(c, node)) continue;
    renderElement(c, node, out, state);
  }
}
