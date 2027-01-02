// The words of a collection that waits in the preview. Pure (no React).
import type { ToldRecords, WaitingCollection } from '../../api/collections-types';

/** A changed record counts whatever changed in it, also a private field. */
const groupsOf = ({ changed, added, removed }: WaitingCollection) =>
  Object.entries({ 'changed in any field': changed, new: added, removed }).filter(
    (group): group is [string, ToldRecords] => !!group[1]?.count,
  );

/** «Recipes: 3 changed in any field, 1 new». */
export function collectionLine(waiting: WaitingCollection): string {
  const name = waiting.name.charAt(0).toUpperCase() + waiting.name.slice(1);
  if (waiting.isWithdrawn) return `${name}: this version was withdrawn and cannot be published`;
  if (!waiting.isPublic) return `${name}: nothing public changed`;
  const counts = groupsOf(waiting).map(([word, { count }]) => `${count} ${word}`);
  return `${name}: ${counts.length > 0 ? counts.join(', ') : 'another version'}`;
}

/** «changed in any field: home/soup, home/bread and 3 more», a line for each kind of change. */
export const recordLines = (waiting: WaitingCollection): string[] =>
  groupsOf(waiting).map(([word, { count, keys }]) => {
    const more = count > keys.length ? ` and ${count - keys.length} more` : '';
    return `${word}: ${keys.join(', ')}${more}`;
  });

export const publishCommand = (site: string, collection: string, preview: string): string =>
  `foliwake publish --site ${site} --collection ${collection} --expect ${preview}`;
