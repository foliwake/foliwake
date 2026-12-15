// Byte sizes on the command line: a number of bytes, or one with k, m or g (powers of 1 024).
const UNITS: Record<string, number> = { '': 1, k: 1024, m: 1024 ** 2, g: 1024 ** 3 };

/** The bytes of `text` ("16k", "256m", "65536"), or null when it is not a size. */
export function parseSize(text: string): number | null {
  const match = /^([1-9][0-9]*)([kmg]?)$/i.exec(text.trim());
  if (match === null) return null;
  const bytes = Number(match[1]) * UNITS[match[2]!.toLowerCase()]!;
  return Number.isSafeInteger(bytes) ? bytes : null;
}
