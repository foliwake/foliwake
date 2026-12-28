// JSON with a line for each of its values. Only the space between its parts is changed: numbers, letters and their
// order stay as they are in the file, which `JSON.parse` and back would not promise (12345678901234567890, 1.0).

/** A string, a sign, or anything else up to the next sign or space. Of valid JSON only. */
const PARTS = /"[^"\\]*(?:\\.[^"\\]*)*"|[[\]{},:]|[^\s[\]{},:"]+/g;

/** Lists in lists in lists would become mostly space. */
const MAX_LENGTH = 2_000_000;

const isOpening = (part: string): boolean => part === '{' || part === '[';
const isClosing = (part: string | undefined): boolean => part === '}' || part === ']';

function isJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/** Null for what is no JSON, or would be too long. */
export function indentJson(text: string): string | null {
  if (!isJson(text)) return null;
  const parts = text.match(PARTS) ?? [];
  const lines: string[] = [];
  let depth = 0;
  let length = 0;
  const add = (piece: string) => {
    lines.push(piece);
    length += piece.length;
  };
  const newLine = () => add(`\n${'  '.repeat(depth)}`);
  for (const [i, part] of parts.entries()) {
    const isEmpty = isOpening(parts[i - 1] ?? '') && isClosing(part);
    if (isClosing(part)) depth -= 1;
    if (isClosing(part) && !isEmpty) newLine();
    add(part === ':' ? ': ' : part);
    if (isOpening(part)) depth += 1;
    const isBeforeValue = part === ',' || (isOpening(part) && !isClosing(parts[i + 1]));
    if (isBeforeValue) newLine();
    if (length > MAX_LENGTH) return null;
  }
  return lines.join('');
}
