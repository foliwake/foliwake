// One page with its art keys written as names of the media catalog: the characters of each key, where the parser finds
// it, and no other byte of the file. The generator's own reading of the image references then has to agree.
import { artKeyOf } from '../content/art-keys.js';
import { documentImageReferences } from '../content/page.js';
import { type ArtPlace, artPlaces } from './art-places.js';

const BOM = '\uFEFF';
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export interface PageText {
  mark: string;
  text: string;
  places: ArtPlace[];
}

export function readPage(bytes: Uint8Array, authoring: string | null): PageText {
  const whole = decoder.decode(bytes);
  const mark = whole.startsWith(BOM) ? BOM : '';
  const text = whole.slice(mark.length);
  return { mark, text, places: artPlaces(text, authoring) };
}

export function rewritten({ mark, text, places }: PageText, authoring: string | null, names: Record<string, string>) {
  let done = 0;
  let next = '';
  for (const { key, start, end } of places) {
    next += `${text.slice(done, start)}asset:${names[key]}`;
    done = end;
  }
  next += text.slice(done);
  const nameOf = (reference: string) => {
    const key = artKeyOf(reference);
    return key === null ? reference : `asset:${names[key]}`;
  };
  const wanted = documentImageReferences(text, authoring).map((reference) => nameOf(reference).trim());
  const found = documentImageReferences(next, authoring).map((reference) => reference.trim());
  if (JSON.stringify(found) !== JSON.stringify(wanted) || artPlaces(next, authoring).length > 0) {
    throw new Error('the rewritten page would not name the planned items');
  }
  return Buffer.from(mark + next, 'utf8');
}
