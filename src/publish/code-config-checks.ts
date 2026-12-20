// The configuration files of a code release that refuse it when invalid (moved out of code.ts): the query index
// configuration (query-index.md §1), the access rules, and the models and collections of structured content, which
// are checked together before any row is read (structured-content.md §3.6).
import { ACCESS_FILE, parseAccessConfig } from '@foliwake/release-formats/access';
import { QUERY_FILE, parseQueryConfig } from '@foliwake/release-formats/query';

import { collectionFilesProblem, isCollectionFile } from '../collections/site-code.js';

/** The model and collection files among a release's files, as text. */
function collectionFilesOf(files: ReadonlyMap<string, Buffer>): Map<string, string> {
  const listed = [...files].filter(([file]) => isCollectionFile(file));
  return new Map(listed.map(([file, bytes]) => [file, bytes.toString('utf8')]));
}

/** Why the configuration files of a release refuse it; empty when they do not. */
export function configFileProblems(files: ReadonlyMap<string, Buffer>): string[] {
  const problems: string[] = [];
  const query = files.get(QUERY_FILE);
  if (query !== undefined) problems.push(...(parseQueryConfig(query).problems ?? []));
  const access = files.get(ACCESS_FILE);
  if (access !== undefined) problems.push(...(parseAccessConfig(access).problems ?? []));
  const collections = collectionFilesProblem(collectionFilesOf(files));
  if (collections !== null) problems.push(collections);
  return problems;
}
