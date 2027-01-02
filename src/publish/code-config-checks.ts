// The configuration files of a code release that refuse it when invalid (moved out of code.ts): the query index
// configuration (query-index.md §1), the access rules, robots.txt, and the models and collections of structured
// content, which are checked together before any row is read (structured-content.md §3.6).
import { ACCESS_FILE, parseAccessConfig } from '@foliwake/release-formats/access';
import { QUERY_FILE, parseQueryConfig } from '@foliwake/release-formats/query';
import { ROBOTS_FILE, robotsFileProblem } from '@foliwake/release-formats/robots-file';

import { lookupAddressProblems } from '../collections/lookup-addresses.js';
import { codePictureOf, collectionFilesProblem, collectionSiteOf, isCollectionFile } from '../collections/site-code.js';

/** The model and collection files among a release's files, as text. */
export function collectionFilesOf(files: ReadonlyMap<string, Buffer>): Map<string, string> {
  const listed = [...files].filter(([file]) => isCollectionFile(file));
  return new Map(listed.map(([file, bytes]) => [file, bytes.toString('utf8')]));
}

/**
 * Until references move to collections, one name is a reference kind (`references/<kind>.json`) or a collection
 * (`collections/<name>.json`), never both: a reference `<name>:<key>` would have two meanings.
 */
function sharedNameProblems(files: ReadonlyMap<string, Buffer>): string[] {
  const names = (root: string) =>
    [...files.keys()].map((file) => new RegExp(`^${root}/([^/]+)\\.json$`).exec(file)?.[1]).filter(Boolean);
  const kinds = new Set(names('references'));
  return names('collections')
    .filter((name) => kinds.has(name))
    .map((name) => `COLLECTION_CONFIG_INVALID: "${name}" is both a reference kind and a collection; rename one`);
}

/** A picture under `collections/<name>/` belongs to the collection `<name>`: one the release must have. */
function pictureFolderProblems(files: ReadonlyMap<string, Buffer>): string[] {
  const folders = new Set([...files.keys()].map((file) => codePictureOf(file)?.collection).filter(Boolean));
  return [...folders]
    .filter((name) => !files.has(`collections/${name}.json`))
    .map(
      (name) => `COLLECTION_CONFIG_INVALID: collections/${name}/ holds pictures, and there is no collection "${name}"`,
    );
}

/** Why the configuration files of a release refuse it; empty when they do not. */
export function configFileProblems(files: ReadonlyMap<string, Buffer>): string[] {
  const problems: string[] = [];
  const query = files.get(QUERY_FILE);
  let indexes: string[] = [];
  if (query !== undefined) {
    const { problems: invalid = [], ...read } = parseQueryConfig(query);
    indexes = read.config?.indices.map((index) => index.target) ?? [];
    problems.push(...invalid, ...('moved' in read && read.moved ? [read.moved] : []));
  }
  const access = files.get(ACCESS_FILE);
  if (access !== undefined) problems.push(...(parseAccessConfig(access).problems ?? []));
  const robots = files.get(ROBOTS_FILE);
  const robotsProblem = robots === undefined ? null : robotsFileProblem(robots);
  if (robotsProblem !== null) problems.push(robotsProblem);
  const collectionFiles = collectionFilesOf(files);
  const collections = collectionFilesProblem(collectionFiles);
  if (collections !== null) problems.push(collections);
  else problems.push(...lookupAddressProblems(collectionSiteOf(collectionFiles), indexes));
  problems.push(...sharedNameProblems(files), ...pictureFolderProblems(files));
  return problems;
}
