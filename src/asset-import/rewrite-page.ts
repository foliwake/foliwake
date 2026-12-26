// One page with its art keys written as names of the media catalog: the characters of each key, where the parser finds
// it, and no other byte of the file.
import { artPlaces } from '../content/art-places.js';

const BOM = '\uFEFF';
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** `nameOf`: the catalog path of a key on this page. Throws EscapedArtKey, or what a key without a name is. */
export function rewrittenPage(
  bytes: Uint8Array,
  authoringDefault: string | null,
  nameOf: ReadonlyMap<string, string>,
): Buffer {
  const whole = decoder.decode(bytes);
  const mark = whole.startsWith(BOM) ? BOM : '';
  const text = whole.slice(mark.length);
  let done = 0;
  let written = mark;
  for (const { key, start, end, line } of artPlaces(text, authoringDefault)) {
    const name = nameOf.get(key);
    if (name === undefined) throw new Error(`line ${line}: the plan has no name for art:${key} on this page`);
    written += `${text.slice(done, start)}asset:${name}`;
    done = end;
  }
  return Buffer.from(written + text.slice(done), 'utf8');
}

/** The names of a page's keys: a key is one picture on a page, by the page's country. */
export function namesBySource(uses: ReadonlyArray<{ source: string; key: string; to: string }>) {
  const names = new Map<string, Map<string, string>>();
  for (const { source, key, to } of uses) {
    names.set(source, (names.get(source) ?? new Map<string, string>()).set(key, to));
  }
  return names;
}
