// The elements of a top-level JSON array, one at a time (docs/contracts/structured-content.md §5.4): the text of each
// element is found by its brackets and quotes alone, so a JSON table file is parsed element by element and the row
// limit and cancellation apply while the array is traversed, never after the whole file was built. Each element is
// then checked and parsed on its own (table.ts); the array's own commas, brackets and end are checked here.

/** Why the text is not one array of values. */
export class JsonArrayProblem extends Error {}

const WHITE = new Set([' ', '\t', '\n', '\r']);

function skipWhite(text: string, at: number): number {
  let i = at;
  while (i < text.length && WHITE.has(text[i]!)) i += 1;
  return i;
}

/** The end (exclusive) of the string literal that starts at `start`. */
function stringEnd(text: string, start: number): number {
  for (let i = start + 1; i < text.length; i += 1) {
    if (text[i] === '\\') i += 1;
    else if (text[i] === '"') return i + 1;
  }
  throw new JsonArrayProblem('a string is not closed');
}

/** The end (exclusive) of the object or array that starts at `start`, by its brackets. */
function containerEnd(text: string, start: number): number {
  let depth = 0;
  for (let i = start; i < text.length; i += 1) {
    const c = text[i]!;
    if (c === '"') i = stringEnd(text, i) - 1;
    else if (c === '{' || c === '[') depth += 1;
    else if ((c === '}' || c === ']') && --depth === 0) return i + 1;
  }
  throw new JsonArrayProblem('an element is not closed');
}

/** The end (exclusive) of the value that starts at `start`. */
function valueEnd(text: string, start: number): number {
  const c = text[start];
  if (c === '"') return stringEnd(text, start);
  if (c === '{' || c === '[') return containerEnd(text, start);
  let i = start;
  while (i < text.length && text[i] !== ',' && text[i] !== ']' && !WHITE.has(text[i]!)) i += 1;
  if (i === start) throw new JsonArrayProblem('an element is missing');
  return i;
}

function arrayEnd(text: string, at: number): void {
  if (skipWhite(text, at) !== text.length) throw new JsonArrayProblem('there is text after the array');
}

/** The text of each element of the array `text` is, in order; refuses anything else. */
export function* arrayElements(text: string): Generator<string> {
  let i = skipWhite(text, 0);
  if (text[i] !== '[') throw new JsonArrayProblem('a JSON table is an array of objects, one per row');
  i = skipWhite(text, i + 1);
  if (text[i] === ']') return arrayEnd(text, i + 1);
  for (;;) {
    const end = valueEnd(text, i);
    yield text.slice(i, end);
    i = skipWhite(text, end);
    if (text[i] === ']') return arrayEnd(text, i + 1);
    if (text[i] !== ',') throw new JsonArrayProblem('an element is not followed by "," or "]"');
    i = skipWhite(text, i + 1);
  }
}
