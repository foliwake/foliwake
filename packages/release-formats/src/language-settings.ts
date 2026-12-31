// The `languages` lines of site.yaml: which folders of the site hold the same pages in other languages.
//
//   languages:
//     default: en                              # optional: whom readers of no listed language get (`x-default`)
//     folders: { /: en, /de: de, /uk: en-GB }  # folder: whom its pages are for (language-tags.ts)
//
// Read and checked here; language-groups.ts says which pages belong together. Nothing is built from the lines yet: a
// code release that has them is refused when it is prepared (LANGUAGES_UNAVAILABLE).
import { PATH_MAX_LENGTH, PATH_PATTERN } from './constants.js';
import { type AudienceTag, readAudienceTag } from './language-tags.js';
import { describeNode, isMap, isPair, isScalar } from './yaml.js';

/** A folder of the site and whom its pages are for; `/` is every page that no other folder has. */
export interface LanguageFolder {
  folder: string;
  audience: AudienceTag;
}

export interface LanguageSettings {
  /** In the order of the file; no folder and no tag twice. */
  folders: LanguageFolder[];
  /** The tag of the folder that is the `x-default`; null: the site names none. */
  default: string | null;
}

/** A group of this many pages is refreshed address by address; more would ask a cache for all its HTML each time. */
export const LANGUAGE_FOLDERS_LIMIT = 100;

/** Why valid `languages` lines still refuse the site code. */
export const LANGUAGES_UNAVAILABLE =
  'languages: not available yet, no page would name its translations; remove the lines.';

type Report = (node: unknown, message: string) => void;
type Pair = { key: unknown; value: unknown };

const LANGUAGES_KEYS = ['default', 'folders'];
const scalarOf = (node: unknown): unknown => (isScalar(node) ? node.value : undefined);
const quoted = (value: unknown): string => JSON.stringify(value ?? null);

function folderProblem(folder: unknown): string | null {
  if (typeof folder !== 'string') return 'must be a folder such as / or /de';
  const isFolder = folder.length <= PATH_MAX_LENGTH && PATH_PATTERN.test(folder);
  return isFolder ? null : 'is not a folder of the site (/ or lower-case segments such as /de or /shop/fr)';
}

function readFolder({ key, value }: Pair, known: LanguageFolder[], report: Report): void {
  const folder = scalarOf(key);
  const problem = folderProblem(folder);
  if (problem !== null) return report(key, `languages.folders: ${quoted(folder)} ${problem}`);
  const { audience, problem: tagProblem } = readAudienceTag(scalarOf(value));
  if (audience === undefined) {
    return report(value ?? key, `languages.folders: the tag of ${folder} ${tagProblem}`);
  }
  // The file cannot name a folder twice: the YAML reader refuses a key that is there twice.
  const other = known.find((one) => one.audience.tag === audience.tag);
  if (other !== undefined) {
    const both = `${other.folder} and ${folder}`;
    return report(value, `languages.folders: ${both} are both for ${audience.tag}; a tag has one folder`);
  }
  known.push({ folder: folder as string, audience });
}

function readFolders(pair: Pair | undefined, languages: unknown, report: Report): LanguageFolder[] {
  if (!pair) {
    report(languages, 'languages names no `folders`: a mapping such as { /: en, /de: de }');
    return [];
  }
  const node = pair.value;
  if (!isMap(node)) {
    report(node ?? pair.key, `languages.folders must be a mapping of folders to tags, found ${describeNode(node)}`);
    return [];
  }
  const pairs = node.items.filter(isPair);
  if (pairs.length < 2 || pairs.length > LANGUAGE_FOLDERS_LIMIT) {
    report(node, `languages.folders names ${pairs.length} folders; give 2 to ${LANGUAGE_FOLDERS_LIMIT}`);
    return [];
  }
  const folders: LanguageFolder[] = [];
  for (const item of pairs) readFolder(item, folders, report);
  return folders;
}

function readDefault(pair: Pair | undefined, folders: readonly LanguageFolder[], report: Report): string | null {
  if (!pair) return null;
  const value = scalarOf(pair.value);
  const { audience, problem } = readAudienceTag(value);
  if (audience === undefined) {
    report(pair.value ?? pair.key, `languages.default ${quoted(value)} ${problem}`);
    return null;
  }
  // Without folders that could be read, their problems are the ones to fix first.
  if (folders.length === 0 || folders.some((folder) => folder.audience.tag === audience.tag)) return audience.tag;
  report(pair.value, `languages.default ${audience.tag} is the tag of no folder in languages.folders`);
  return null;
}

function pairsOf(map: { items: unknown[] }, report: Report): Map<string, Pair> {
  const pairs = new Map<string, Pair>();
  for (const pair of map.items.filter(isPair)) {
    const key = scalarOf(pair.key);
    if (typeof key === 'string' && LANGUAGES_KEYS.includes(key)) pairs.set(key, pair);
    else report(pair.key, `languages: unknown key ${quoted(key)}; allowed: ${LANGUAGES_KEYS.join(', ')}`);
  }
  return pairs;
}

/** The settings of the `languages` value `node`; every problem is reported. */
export function readLanguages(node: unknown, report: Report): LanguageSettings {
  if (!isMap(node)) {
    report(node, `languages must be a mapping with \`folders\`, found ${describeNode(node)}`);
    return { folders: [], default: null };
  }
  const pairs = pairsOf(node, report);
  const folders = readFolders(pairs.get('folders'), node, report);
  return { folders, default: readDefault(pairs.get('default'), folders, report) };
}
