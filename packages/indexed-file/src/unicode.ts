// Text rules of format 2 (spec §6.1): well-formed Unicode, every code point assigned, in NFC.
//
// NFC is stable for assigned code points: once a character is encoded, its normalization never changes. A code
// point that is unassigned in one Unicode version may normalize differently once it is assigned, so a string
// with one is refused, and two implementations never write different bytes for the same text. An
// implementation with an older Unicode version refuses text with code points it does not know yet.

const UNASSIGNED = /\p{Cn}/u;

/** Why `text` may not be stored, or null. */
export function textProblem(text: string): string | null {
  if (!text.isWellFormed()) return 'a string with a lone surrogate';
  if (UNASSIGNED.test(text)) return 'a string with an unassigned code point';
  if (text.normalize('NFC') !== text) return 'a string that is not in NFC';
  return null;
}
