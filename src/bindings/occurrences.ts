// Occurrence ids (structured-content.md §6.1): where a use of a binding is on a page, and its ordinal there. One
// grammar for every binding domain (entities now, assets with the media catalog): 2 to 4 segments of
// `a-z 0-9 _ -` (1 to 64 each) joined by `:`, at most 128 characters.

/** The grammar of an occurrence id. */
export const OCCURRENCE = /^[a-z0-9_-]{1,64}(:[a-z0-9_-]{1,64}){1,3}$/;

/** The most characters of one occurrence id. */
export const OCCURRENCE_CHARS = 128;

/** Where on a page a use is: the running text (`body`), a block field (`block`), the front matter (`front:image`). */
export type OccurrencePlace = 'body' | 'block' | 'front';

/** True for a valid occurrence id. */
export function isOccurrence(id: string): boolean {
  return id.length <= OCCURRENCE_CHARS && OCCURRENCE.test(id);
}

/** The occurrence id of a place and its parts (`body`, `ref`, 3 → `body:ref:3`); throws for an invalid one. */
export function occurrenceId(place: OccurrencePlace, ...parts: Array<string | number>): string {
  const id = [place, ...parts.map(String)].join(':');
  if (!isOccurrence(id)) throw new Error(`occurrence id: "${id}" is not 2 to 4 segments of a-z, 0-9, "_", "-"`);
  return id;
}

/** Hands out the ids of references in running text in document order: `body:ref:1`, `body:ref:2`, … */
export function bodyReferenceIds(): () => string {
  let ordinal = 0;
  return () => occurrenceId('body', 'ref', ++ordinal);
}
