// The strict checks that the stored objects of a lookup share: exactly the members of the format, in their types.
import type { Digest } from '@foliwake/versioned-repository/canonical';

/** The object, when it has exactly these members; else null. */
export function exactMembers(value: unknown, members: readonly string[]): Record<string, unknown> | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const names = Object.keys(value);
  if (names.length !== members.length || !members.every((name) => Object.hasOwn(value, name))) return null;
  return value as Record<string, unknown>;
}

export const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

export const digestOr = (value: unknown): Digest | null =>
  typeof value === 'string' && /^sha256:[0-9a-f]{64}$/.test(value) ? (value as Digest) : null;

/** A list of texts in strictly rising order, or null. */
export function sortedTexts(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const isSorted = value.every((text, i) => typeof text === 'string' && (i === 0 || (value[i - 1] as string) < text));
  return isSorted ? (value as string[]) : null;
}

/** The JSON value of UTF-8 bytes; null when they are not JSON (no object of a lookup is null). */
export function jsonOf(bytes: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    return null;
  }
}
