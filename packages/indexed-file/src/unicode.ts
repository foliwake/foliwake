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

/** Why `text` may not be stored, or null. */
export function textProblem(text: string): string | null {
  if (ASCII.test(text)) return null;
  if (!text.isWellFormed()) return 'a string with a lone surrogate';
  if (UNASSIGNED.test(text)) return 'a string with a code point not assigned in Unicode 15.1';
  if (text.normalize('NFC') !== text) return 'a string that is not in NFC';
  return null;
}
