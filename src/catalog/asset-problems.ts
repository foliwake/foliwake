// What is said at a reference that names nothing its place can use (docs/contracts/media-catalog.md §6). One text per
// case, for a sync, a preview, `page check` and `foliwake dev` alike.
import { ASSET_SCHEME, type AssetProblem, type AssetUseKind, type AssetVersion } from '../content/page-assets.js';
import type { NameProblem } from './references.js';

const problem = (code: string, message: string, fix: string): AssetProblem => ({ kind: 'problem', code, message, fix });

const FORMS = 'Write `asset:<path>`, e.g. `asset:maps/old-town`, or `asset:~<item id>`.';

const WHY: Readonly<Record<NameProblem, string>> = {
  form: 'is not a reference to the media catalog: a path is lower-case words with `-`, `_` and `/`, without an extension',
  version: 'names a version, and a reference cannot name one yet: a page takes the current version',
  library: 'names the library of an organisation, which does not exist yet',
};

export const badReference = (reference: string, why: NameProblem): AssetProblem =>
  problem('CONTENT_ASSET_INVALID', `${JSON.stringify(reference)} ${WHY[why]}.`, FORMS);

/** `near`: existing names to suggest; empty also for a caller who may not see them. */
export function unknownAsset(reference: string, near: readonly string[]): AssetProblem {
  const names = near.map((name) => `\`asset:${name}\``).join(', ');
  const search = 'Search the catalog: `foliwake asset ls --query <words>`.';
  const fix = near.length > 0 ? `Did you mean ${names}? ${search}` : search;
  const message = `The media catalog of this site has no item ${JSON.stringify(reference)}.`;
  return problem('CONTENT_ASSET_UNKNOWN', message, fix);
}

/** The command that takes an item out of the trash. A shell would read `~<id>` as a folder, so it is quoted. */
export const restoreCommand = (name: string): string =>
  `foliwake asset restore ${name.startsWith('~') ? `'${name}'` : name}`;

/** The item is there and keeps its name; the command takes the name as the author wrote it. */
export function trashedAsset(reference: string, use: AssetUseKind): AssetProblem {
  const command = restoreCommand(reference.trim().slice(ASSET_SCHEME.length));
  return problem(
    'CONTENT_ASSET_TRASHED',
    `${JSON.stringify(reference)} is in the trash of the media catalog.`,
    `Restore it: \`${command}\`. Or name another ${use === 'file' ? 'file' : 'picture'}.`,
  );
}

/** An SVG that was added only to be downloaded was not checked, and a file never becomes a picture. */
const ADDED_AS_DOWNLOAD = 'Add the SVG to the media catalog again under another name, as a picture.';

export const notAPicture = (reference: string, { kind, original }: AssetVersion): AssetProblem =>
  problem(
    'CONTENT_ASSET_KIND',
    `${JSON.stringify(reference)} is of the kind "${kind}", and an image is needed here.`,
    `${original === 'svg' ? ADDED_AS_DOWNLOAD : 'Name an item that is a picture.'} To link this file, write \`[text](${reference.trim()})\` without the \`!\`.`,
  );

/** The place is a link. */
export const isAPicture = (reference: string): AssetProblem =>
  problem(
    'CONTENT_ASSET_KIND',
    `${JSON.stringify(reference)} is a picture, and a link takes a file of any other kind: a recording, a table, ` +
      'GeoJSON, an indexed file, a document.',
    `Show the picture: \`![what it shows](${reference.trim()})\`. Or name an item that is a file.`,
  );

export const megabytes = (bytes: number): string => `${(bytes / (1024 * 1024)).toFixed(1)} MB`;

export const overLimit = (reference: string, bytes: number, maxBytes: number): AssetProblem =>
  problem(
    'CONTENT_ASSET_TOO_LARGE',
    `Image ${JSON.stringify(reference)} is ${megabytes(bytes)}; the limit is ${megabytes(maxBytes)}.`,
    'Add a smaller version of the item, or raise the image limit of the site.',
  );

/** `foliwake dev`: a file of the drafts folder claims the name and cannot be shown for it. */
export const badDraft = (message: string, fix: string): AssetProblem => problem('CONTENT_ASSET_DRAFT', message, fix);

/** The name means another item than in the snapshot selected now: nobody is given another picture unasked. */
export const reboundAsset = (reference: string, before: string, now: string): AssetProblem =>
  problem(
    'CONTENT_ASSET_REBOUND',
    `${JSON.stringify(reference)} meant the item ${before} when this source was last synced, and means ${now} now.`,
    `To take the new item, write \`asset:~${now}\`; to keep the earlier one, \`asset:~${before}\`.`,
  );

/** A snapshot that does not say which item a reference of its pages means. */
export const unresolvedAsset = (reference: string): AssetProblem =>
  problem(
    'CONTENT_ASSET_UNKNOWN',
    `${JSON.stringify(reference)} was not looked up when its source was last synced.`,
    'Sync the source again, then preview the page.',
  );

export const missingItem = (reference: string, id: string): AssetProblem =>
  problem(
    'CONTENT_ASSET_UNKNOWN',
    `${JSON.stringify(reference)} means the item ${id}, which the media catalog of this site does not have.`,
    'Name another item, sync the source, then preview the page.',
  );
