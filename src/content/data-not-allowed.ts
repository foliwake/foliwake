// A link to a data file of a kind this site does not take: an opt-in kind that `files.allow` does not name, or any
// data file on a site without the `files` setting. Nothing publishes such a file, so the link leads nowhere. Each is
// marked before blocks are read (page-data.ts) and reported once, where it stands: in running text as a warning
// (page-walk.ts; the page itself is fine), in a block field as that block's error (site-block-inline.ts).
import type { Link, Node } from 'mdast';

import { type DataSettings, type FileKind, allowableKinds, extensionsOf } from '../files/kinds.js';
import { kindNotAllowed } from './data-reference.js';

export const DATA_NOT_ALLOWED = 'CONTENT_DATA_NOT_ALLOWED';

/** What is wrong with the link and what to write where. */
export interface NotAllowedProblem {
  message: string;
  fix: string;
}

type MarkedData = { foliwakeDataNotAllowed?: NotAllowedProblem };

/** Marks a link whose data file this site does not take; other links stay as they are. */
export function markIfNotAllowed(link: Link, settings: DataSettings | null): void {
  const kind = kindNotAllowed(link.url, settings);
  if (kind === null) return;
  const problem = { message: messageOf(link.url, kind, settings), fix: fixOf(kind, settings) };
  link.data = { ...(link.data ?? {}), foliwakeDataNotAllowed: problem } as Link['data'];
}

/** The problem of a marked link; undefined for every other node. */
export function notAllowedProblem(node: Node): NotAllowedProblem | undefined {
  return (node.data as MarkedData | undefined)?.foliwakeDataNotAllowed;
}

function messageOf(url: string, kind: FileKind, settings: DataSettings | null): string {
  const link = `The page links ${JSON.stringify(url)}, a file of the kind "${kind.id}".`;
  const reason =
    settings === null ? 'This site has no "files" setting' : 'The settings of this site do not allow this kind';
  return `${link} ${reason}, so the file is not published and the link leads nowhere.`;
}

function fixOf(kind: FileKind, settings: DataSettings | null): string {
  const kinds = list(kindsToAllow(kind, settings));
  if (settings?.settingName === 'data') return renameFix(kinds);
  if (settings !== null) return writeFix(`"allow": ${kinds} inside "files"`, `files.allow '${kinds}'`);
  if (kind.availability === 'always') return writeFix('"files": {}', "files '{}'");
  return writeFix(`"files": {"allow": ${kinds}}`, `files.allow '${kinds}'`);
}

function writeFix(setting: string, argument: string): string {
  const inFile = `In foliwake.config.json, write ${setting} in the entry of this site.`;
  return `${inFile} For a site on a server, run \`foliwake site set ${argument}\`.`;
}

// `data` lists extensions, not kinds, and a site may not have both settings.
function renameFix(kinds: string): string {
  const instead = `remove it and write "files": {"allow": ${kinds}} instead`;
  const where = 'in foliwake.config.json, or with `foliwake site edit` for a site on a server';
  return `This site has the old setting "data": ${instead}, ${where}.`;
}

// The kinds the site allows already stay in the list, so that following the advice turns none of them off.
function kindsToAllow(wanted: FileKind, settings: DataSettings | null): string[] {
  const allowed = settings?.allow ?? [];
  const isKept = (kind: FileKind) => extensionsOf(kind).some((extension) => allowed.includes(extension));
  return allowableKinds()
    .filter((kind) => kind === wanted || isKept(kind))
    .map((kind) => kind.id);
}

const list = (ids: readonly string[]): string => `[${ids.map((id) => JSON.stringify(id)).join(', ')}]`;
