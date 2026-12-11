// Where the lines of a generated page come from (contract §5): a location map per page and the
// origin of one line, a position in a file or an element of a structured document. The engine
// uses them to point diagnostics at what an author can edit.

/**
 * Where the lines of the generated Markdown document come from. Lines are
 * 1-based and count every line of the document, front matter included;
 * ranges are inclusive. `identity`: line L, column C of the document is line
 * L, column C of `file` (Markdown sources). `ranges`: a diagnostic on line L
 * gets the origin of the first range with fromLine <= L <= toLine (a file
 * origin is shifted by L - fromLine and keeps the column; an element origin
 * is used as is); a line no range covers gets no origin.
 */
export type LocationMap =
  | { kind: 'identity'; file: string }
  | { kind: 'ranges'; ranges: Array<{ fromLine: number; toLine: number; origin: Origin }> };

export type Origin =
  | { kind: 'file'; file: string; line: number; column: number }
  | { kind: 'element'; document: string; tab: string | null; element: string; field: string | null };
