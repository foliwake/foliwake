// Text rules of format 2 (spec §6.1): well-formed Unicode, every code point assigned in Unicode 15.1, in NFC.
//
// The repertoire is pinned (unicode-assigned.ts, generated): every implementation accepts the same text whatever
// its own Unicode version, as long as that version is 15.1 or later. NFC never changes for assigned code points,
// so the runtime's NFC of such text is the same everywhere.
import { ASSIGNED_RANGES } from './unicode-assigned.js';

const ASCII = /^[\u0000-\u007f]*$/;

function rangeClass(ranges: string): string {
  return ranges
    .split(' ')
    .map((range) => {
      const [start, end] = range.split('-') as [string, string];
      return start === end ? `\\u{${start}}` : `\\u{${start}}-\\u{${end}}`;
    })
    .join('');
}

/** Any code point outside the pinned repertoire. */
const UNASSIGNED = new RegExp(`[^${rangeClass(ASSIGNED_RANGES)}]`, 'u');

/** A run of marks long enough for its order to matter for time. */
const MARK_RUN = /\p{M}{32,}/gu;

/**
 * Whether a long run of marks is out of the order NFC puts marks in, or holds one that NFC always replaces. Such text
 * is not in NFC. Found here in linear time: sorting the run, as `normalize` would, takes time quadratic in its length
 * (minutes for 1 MiB, in one call that cannot be interrupted).
 */
function hasDisorderedMarks(text: string): boolean {
  for (const [run] of text.matchAll(MARK_RUN)) {
    let previous = '';
    for (const mark of run) {
      if (mark.normalize('NFC') !== mark) return true;
      const isSwapped = mark !== previous && (previous + mark).normalize('NFC') === mark + previous;
      if (previous !== '' && isSwapped) return true;
      previous = mark;
    }
  }
  return false;
}

/** Why `text` may not be stored, or null. */
export function textProblem(text: string): string | null {
  if (ASCII.test(text)) return null;
  if (!text.isWellFormed()) return 'a string with a lone surrogate';
  if (UNASSIGNED.test(text)) return 'a string with a code point not assigned in Unicode 15.1';
  if (hasDisorderedMarks(text) || text.normalize('NFC') !== text) return 'a string that is not in NFC';
  return null;
}
