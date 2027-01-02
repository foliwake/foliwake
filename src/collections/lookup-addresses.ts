// The addresses of a site's lookups against the other files that the same code serves as JSON: the path rules are those
// of a query index, and no index of query.yaml stands at the address of a lookup or among its records.
import { targetProblem } from '@foliwake/release-formats/query';
import { type CollectionSite, isLookupAddress, lookupOf } from '@foliwake/tabular-core';

/** The lookups of a code by collection name. */
export function lookupsOf(site: CollectionSite | null) {
  return [...(site?.collections.values() ?? [])].flatMap((collection) => {
    const output = lookupOf(collection);
    return output === null ? [] : [{ name: collection.name, collection, output }];
  });
}

/** Why the lookups of a code cannot be served; empty when they can. `indexes`: the targets of its query.yaml. */
export function lookupAddressProblems(site: CollectionSite | null, indexes: readonly string[]): string[] {
  return lookupsOf(site).flatMap(({ name, output: { target } }) => {
    const refused = (why: string) => `COLLECTION_CONFIG_INVALID: collections/${name}.json: the lookup ${target} ${why}`;
    // `/code` is free as `/code.json`, and its records would lie among the files of the site's code.
    const problem = targetProblem(`${target}.json`) ?? targetProblem(`${target}/records.json`);
    if (problem !== null) return [refused(problem)];
    const taken = indexes.find((index) => isLookupAddress(target, index));
    return taken === undefined ? [] : [refused(`has the address of the index ${taken} of query.yaml`)];
  });
}
