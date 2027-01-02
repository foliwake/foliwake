// The names of catalog items in the records of a lookup (docs/contracts/structured-content.md §5.8). A name is a whole
// value, `asset:<path>` or `asset:~<id>`, of a field of type `string`, or at any depth of a `json` field. Each becomes the
// picture it means; who knows that is the caller: the catalog at a preview, or the stored version when its records are
// made again.
import type { LookupMedia, LookupPicture } from '@foliwake/release-formats/lookups';
import type { LookupRecords, Model } from '@foliwake/tabular-core';

import { isAssetReference } from '../content/page-assets.js';

/** What the names mean, or why one of them cannot be shown. */
export type PicturesOf = (references: readonly string[]) => Promise<ReadonlyMap<string, LookupMedia | PictureProblem>>;

export interface PictureProblem {
  problem: string;
}

/** Names that lead nowhere; the message names records, fields and references, which are public. */
export class PicturesRefused extends Error {}

const LISTED = 20;

type Visit = (reference: string) => unknown;

/** The value with each name in it replaced by what `visit` gives. */
function replaced(value: unknown, visit: Visit): unknown {
  if (typeof value === 'string') return isAssetReference(value) ? visit(value.trim()) : value;
  if (Array.isArray(value)) return value.map((item) => replaced(item, visit));
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, replaced(item, visit)]));
}

const pictureFields = (model: Model): ReadonlySet<string> =>
  new Set(model.fields.filter(({ type }) => type === 'string' || type === 'json').map(({ name }) => name));

/** Where a name stands, for a message. */
interface Place {
  key: string;
  scope: string | null;
  field: string;
}

function withNames(
  parts: readonly LookupRecords[],
  fields: ReadonlySet<string>,
  visit: (name: string, at: Place) => unknown,
) {
  return parts.map((part) => ({
    ...part,
    records: part.records.map(({ key, fields: values }) => ({
      key,
      fields: Object.fromEntries(
        Object.entries(values).map(([field, value]) => {
          const at = { key, scope: part.scope, field };
          return [field, fields.has(field) ? replaced(value, (name) => visit(name, at)) : value];
        }),
      ),
    })),
  }));
}

const placeText = ({ key, scope, field }: Place): string =>
  `record "${key}"${scope === null ? '' : ` of "${scope}"`}, field "${field}"`;

function refuseProblems(problems: ReadonlyMap<string, string>): void {
  if (problems.size === 0) return;
  const more = problems.size > LISTED ? `; and ${problems.size - LISTED} more names` : '';
  throw new PicturesRefused(`${[...problems.values()].slice(0, LISTED).join('; ')}${more}`);
}

/** The records with their pictures, and the pictures by name, sorted. Without a name nobody is asked. */
export async function withPictures(parts: readonly LookupRecords[], model: Model, picturesOf: PicturesOf) {
  const fields = pictureFields(model);
  const places = new Map<string, Place>();
  withNames(parts, fields, (name, at) => {
    if (!places.has(name)) places.set(name, at);
    return null;
  });
  if (places.size === 0) return { parts, media: [] };
  const names = [...places.keys()].sort();
  const found = await picturesOf(names);
  const pictures = new Map<string, LookupPicture>();
  const problems = new Map<string, string>();
  const media: LookupMedia[] = [];
  for (const name of names) {
    const entry = found.get(name) ?? { problem: `${JSON.stringify(name)} was not looked up` };
    if ('problem' in entry) {
      problems.set(name, `${placeText(places.get(name)!)}: ${entry.problem}`);
      continue;
    }
    media.push(entry);
    pictures.set(name, entry.picture);
  }
  refuseProblems(problems);
  return { parts: withNames(parts, fields, (name) => pictures.get(name)!), media };
}
