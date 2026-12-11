// The state of one tab conversion (convert.ts): the Markdown lines written so far with their line ranges,
// the warnings and errors found, and the helpers every part of the conversion writes through.
import type { Origin } from 'foliwake/plugin-api';

import type { ConvertInput, ConvertOutput, ElementOrigin, Issue } from './convert-types.js';

/** One conversion in progress: its input and everything it has written or found so far. */
export interface Writer {
  readonly documentId: string;
  readonly tabId: string | null;
  readonly tab: any;
  readonly images: ConvertInput['images'];
  readonly lines: string[];
  readonly ranges: ConvertOutput['ranges'];
  readonly warnings: Issue[];
  readonly errors: Issue[];
  readonly imageOrigins: Map<string, Origin>;
  readonly warnedOnce: Set<string>;
}

/** An empty conversion of `input`'s tab. */
export function createWriter(input: ConvertInput): Writer {
  const { documentId, tabId, tab, images } = input;
  return {
    documentId,
    tabId,
    tab,
    images,
    lines: [],
    ranges: [],
    warnings: [],
    errors: [],
    imageOrigins: new Map(),
    warnedOnce: new Set(),
  };
}

/** The origin of `element` (and `field`) in the converted tab. */
export function origin(w: Writer, element: string, field: string | null = null): ElementOrigin {
  return { kind: 'element', document: w.documentId, tab: w.tabId, element, field };
}

/** Records a problem in `list` (the writer's warnings or errors). */
export function issue(list: Issue[], code: string, at: Origin, message: string, fix: string | null = null): number {
  return list.push({ code, message, fix, origin: at });
}

/** A SOURCE_UNSUPPORTED warning, recorded once per `key` and conversion. */
export function warnOnce(w: Writer, key: string, at: Origin, message: string, fix: string | null = null): void {
  if (w.warnedOnce.has(key)) return;
  w.warnedOnce.add(key);
  issue(w.warnings, 'SOURCE_UNSUPPORTED', at, message, fix);
}

/** Appends lines mapped to `at`. */
export function emit(w: Writer, block: string[], at: Origin): void {
  if (block.length === 0) return;
  const from = w.lines.length + 1;
  w.lines.push(...block);
  w.ranges.push({ fromLine: from, toLine: w.lines.length, origin: at });
}

/** A blank separator line before a new block (unmapped). */
export function separate(w: Writer): void {
  if (w.lines.length > 0 && w.lines[w.lines.length - 1] !== '') w.lines.push('');
}
