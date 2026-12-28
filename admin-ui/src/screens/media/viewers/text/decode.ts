// The bytes at the start of a file as text, or not at all: a wrong guess would show other letters than the file has.

/**
 * UTF-8 only; null for bytes that are none, or that hold a zero, as files of a program do. A file that was not read to
 * its end may stop inside a letter, which is left out.
 */
export function decodeText(bytes: Uint8Array, isCut: boolean): string | null {
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes, { stream: isCut });
    return text.includes('\0') ? null : text;
  } catch {
    return null;
  }
}
