// The pattern of a block argument (`:::name <word>`, checked in pack.ts): anchored, at most
// MAX_PATTERN characters, and a valid regular expression with the `u` flag.

/** The longest argument pattern of a block, in characters. */
export const MAX_PATTERN = 1024;

type Fail = (pointer: string, message: string) => void;

/** The compiled pattern, or null once the reason is reported at `pointer`. */
export function parseArgumentPattern(source: string, pointer: string, fail: Fail): RegExp | null {
  const anchored = source.startsWith('^') && source.endsWith('$');
  if (!anchored || source.length > MAX_PATTERN) {
    fail(pointer, `The argument pattern must be anchored (^…$) and at most ${MAX_PATTERN} characters.`);
    return null;
  }
  try {
    return new RegExp(source, 'u');
  } catch {
    fail(pointer, 'The argument pattern is not a valid regular expression.');
    return null;
  }
}
