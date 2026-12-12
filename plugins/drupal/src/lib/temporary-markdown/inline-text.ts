// TEMPORARY: part of the isolated conversion behind ../convert-temporary.ts.
// Inline content rendered as one block's text, then checked: bold/italic delimiters that touch must
// still pair as written, and every run must open and close where CommonMark flanking allows it.
import type { ElementNode, HtmlNode } from './html.js';
import { inline, type Out, type Run } from './inline.js';
import { InlineBuffer } from './inline-buffer.js';
import { describe, problem, type Conversion } from './report.js';

const PUNCT = /[\p{P}\p{S}]/u;
const UWS = /[\s\u00a0]/u;

type Delimiter = { at: number; length: number; kind: 'open' | 'close'; marker: string; el: ElementNode };

/** The opening and closing delimiters of every run, by position. */
function delimitersOf(runs: Run[]): Delimiter[] {
  return runs
    .flatMap((r) => [
      { at: r.open, length: r.marker.length, kind: 'open' as const, marker: r.marker, el: r.el },
      { at: r.close, length: r.marker.length, kind: 'close' as const, marker: r.marker, el: r.el },
    ])
    .sort((a, b) => a.at - b.at);
}

/** The delimiters from `k` on that touch each other (at least the one at `k`). */
function touchingGroup(tokens: Delimiter[], k: number): Delimiter[] {
  const group = [tokens[k] as Delimiter];
  while (k + group.length < tokens.length) {
    const last = group[group.length - 1] as Delimiter;
    const next = tokens[k + group.length] as Delimiter;
    if (next.at !== last.at + last.length) break;
    group.push(next);
  }
  return group;
}

/**
 * Delimiters that touch form one delimiter run in CommonMark. Safe: a closer directly followed by an
 * opener of the OTHER kind ("*a***b**"), and nested openers/closers of different kinds ("***x***").
 * Anything else (e.g. "**a*****b***") could re-pair the delimiters: refused, never guessed.
 */
function checkTouchingDelimiters(c: Conversion, runs: Run[]): void {
  const tokens = delimitersOf(runs);
  for (let k = 0; k < tokens.length;) {
    const group = touchingGroup(tokens, k);
    k += group.length;
    if (group.length === 1) continue;
    const kinds = group.map((t) => t.kind).join(',');
    const markers = new Set(group.map((t) => t.marker));
    const pairing = kinds === 'close,open' || kinds === 'open,open' || kinds === 'close,close';
    const safe = group.length === 2 && markers.size === 2 && pairing;
    if (!safe) {
      const el = (group[0] as Delimiter).el;
      const message =
        `${describe(el)} touches other bold/italic markup in a way Markdown emphasis cannot express ` +
        'unambiguously; add a space or simplify the formatting';
      problem(c, el, describe(el), message);
    }
  }
}

/** Whether a delimiter next to `inside` (its content side) and `outside` can open or close there. */
function flanks(inside: string, outside: string): boolean {
  if (inside === '' || UWS.test(inside)) return false;
  return !PUNCT.test(inside) || outside === '' || outside === '\n' || UWS.test(outside) || PUNCT.test(outside);
}

/** Every run must be left-flanking at its opener and right-flanking at its closer. */
function checkFlanking(c: Conversion, runs: Run[], text: string): void {
  for (const run of runs) {
    const before = run.open === 0 ? '' : (text[run.open - 1] ?? '');
    const first = text[run.open + run.marker.length] ?? '';
    const last = text[run.close - 1] ?? '';
    const after = text[run.close + run.marker.length] ?? '';
    if (flanks(first, before) && flanks(last, after)) continue;
    const kind = run.el.name === 'strong' ? 'bold' : 'italic';
    const message =
      `${describe(run.el)} starts or ends next to punctuation that is directly attached to a letter, ` +
      'so it cannot be written as Markdown emphasis; add a space or move the punctuation inside or ' +
      `outside the ${kind} text`;
    problem(c, run.el, describe(run.el), message);
  }
}

/** Inline content rendered as one block's text (whitespace trimmed, flanking checked). */
export function inlineText(c: Conversion, children: HtmlNode[], { inHeading }: { inHeading: boolean }): string {
  const out: Out = { s: new InlineBuffer(), runs: [], lastClosed: new Map() };
  inline(c, children, out, { inLink: false, inHeading, active: [] });
  out.s.trimSpaces();
  const text = out.s.toString().replace(/\\\n$/, '');
  checkTouchingDelimiters(c, out.runs);
  checkFlanking(c, out.runs, text);
  return text;
}
